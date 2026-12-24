import { CHAT_SESSION_ID } from "../app/config.js";
import type { BackgroundCompactions, CompactionJob } from "../agent/preflight.js";
import type { TurnCheckpointController, TurnCheckpointStore } from "../session/turn-checkpoints.js";
import type { TranscriptMessage } from "../session/index.js";
import type { AskOutcome } from "../tools/ask-user.js";
import type { Channel } from "./channel.js";
import type { LoopFn, GatewayOptions, ResumedTurnObserver } from "./gateway-types.js";
import { ServerShutdownInterrupt } from "./gateway-notices.js";

export const DEFAULT_QUESTION_TIMEOUT_MS = 1_800_000;

/** A message whose turn has not written it to the transcript yet. */
interface UnrecordedMessage {
  message: TranscriptMessage;
  stored: () => void;
}

export interface SessionSlot {
  /** In arrival order; the next turn that gets to record writes them all. */
  unrecorded: UnrecordedMessage[];
  inProgress?: AbortController;
  /** The running turn belongs to a call: other messages wait instead of cutting it. */
  inCall?: () => boolean;
  last: Promise<unknown>;
  /** Serializes harness-injected turns (subagent results) behind user turns of the session. */
  queueTail: Promise<unknown>;
}

/** A `clarify` question waiting on one conversation. */
export interface PendingAsk {
  /** The caller's options, without the free-text alternative. */
  options: string[];
  freeText: boolean;
  token: string;
  resolve: (outcome: AskOutcome) => void;
  reject: (err: Error) => void;
}

export interface GatewayState {
  channels: Map<string, Channel>;
  handle: LoopFn;
  session: GatewayOptions["session"];
  trace: GatewayOptions["trace"];
  metricsPath: string | undefined;
  afterTurn: GatewayOptions["afterTurn"];
  addOutputTokensFn: GatewayOptions["addOutputTokens"];
  forceReviewFn: GatewayOptions["forceReview"];
  resolveSession: GatewayOptions["resolveSession"];
  pendingAsks: Map<string, PendingAsk>;
  /** Monotonic per question: a stale button cannot resolve the current one. */
  askToken: number;
  questionTimeoutMs: number;
  slots: Map<string, SessionSlot>;
  activeCheckpoints: Map<string, TurnCheckpointController>;
  turnStore: TurnCheckpointStore | undefined;
  reviewCtrl: AbortController;
  resumedTurnObserver?: ResumedTurnObserver;
  compactions: BackgroundCompactions;
  closed: boolean;
}

export function resolveSessionId(state: GatewayState, id?: string): string {
  const wanted = (id ?? "").trim();
  if (state.resolveSession !== undefined) return state.resolveSession(wanted === "" ? undefined : wanted);
  return wanted === "" ? CHAT_SESSION_ID : wanted;
}

export function slot(state: GatewayState, sessionId: string): SessionSlot {
  let found = state.slots.get(sessionId);
  if (found === undefined) {
    found = { unrecorded: [], last: Promise.resolve(), queueTail: Promise.resolve() };
    state.slots.set(sessionId, found);
  }
  return found;
}

export async function recordWaiting(state: GatewayState, sessionId: string): Promise<void> {
  const current = slot(state, sessionId);
  const batch = current.unrecorded.splice(0);
  if (batch.length === 0) return;
  try {
    await state.session?.recordTurn(batch.map((item) => item.message), sessionId);
  } catch (err) {
    current.unrecorded.unshift(...batch);
    throw err;
  }
  for (const item of batch) item.stored();
}

export async function traceEvent(state: GatewayState, kind: string, detail: string): Promise<void> {
  try {
    await state.trace?.(kind, detail);
  } catch {
    // best-effort trace: never breaks turn execution
  }
}

export async function drain(state: GatewayState): Promise<void> {
  for (;;) {
    const pending: Promise<unknown>[] = [];
    const owners: SessionSlot[] = [];
    for (const current of state.slots.values()) {
      pending.push(current.last, current.queueTail);
      owners.push(current);
    }
    await Promise.all(pending);
    if (owners.every((current, i) => pending[2 * i] === current.last && pending[2 * i + 1] === current.queueTail)) break;
  }
  await state.compactions.drain();
}

export function compactAfterTurn(state: GatewayState, sessionId: string, compact: CompactionJob): void {
  if (state.closed) return;
  const current = slot(state, sessionId);
  if (current.inProgress !== undefined) {
    void current.last.then(() => compactAfterTurn(state, sessionId, compact));
    return;
  }
  state.compactions.start(sessionId, compact);
}

export function isBusy(state: GatewayState, sessionId?: string): boolean {
  if (sessionId === undefined || sessionId.trim() === "") {
    for (const current of state.slots.values()) if (current.inProgress !== undefined) return true;
    return false;
  }
  return slot(state, sessionId).inProgress !== undefined;
}

/** Cuts a turn on purpose: its checkpoint is removed so the next start does not resume it. */
export function stopCheckpoint(state: GatewayState, sessionId?: string): void {
  if (sessionId === undefined || sessionId.trim() === "") {
    for (const [key, ctl] of state.activeCheckpoints) {
      state.activeCheckpoints.delete(key);
      ctl.stop();
    }
    return;
  }
  const ctl = state.activeCheckpoints.get(sessionId);
  if (ctl !== undefined) {
    state.activeCheckpoints.delete(sessionId);
    ctl.stop();
  }
}

/** The conversation was deleted: ends its running turn before the caller erases what it left. */
export async function stopSession(state: GatewayState, sessionId: string): Promise<void> {
  stopCheckpoint(state, sessionId);
  state.compactions.cancel(sessionId);
  const current = state.slots.get(sessionId);
  if (current === undefined) return;
  while (current.inProgress !== undefined) {
    current.inProgress.abort(new Error("The conversation was deleted"));
    await current.last;
  }
  for (const item of current.unrecorded.splice(0)) item.stored();
}

/** Aborts the in-flight turns (shutdown): without it SIGTERM waits on a turn that may never end. */
export function abortInProgress(state: GatewayState): void {
  for (const current of state.slots.values()) {
    try {
      current.inProgress?.abort(new ServerShutdownInterrupt());
    } catch {
      // best-effort: shutdown must not throw
    }
  }
}

/** Runs the post-turn hook in the background: a new message does not abort it. */
export function fireReview(
  state: GatewayState,
  turn: TranscriptMessage[],
  user: string,
  sessionId: string,
  outputTokens?: number,
): void {
  if (outputTokens !== undefined && outputTokens > 0) state.addOutputTokensFn?.(outputTokens, sessionId);
  const hook = state.afterTurn;
  if (!hook) return;
  const copy = turn.map((m) => ({ ...m }));
  void Promise.resolve()
    .then(() => hook(copy, { user, signal: state.reviewCtrl.signal, sessionId }))
    .catch(() => {
      // best-effort: review never breaks turn execution
    });
}

/** Triggers a review immediately (e.g. after compaction). */
export function triggerReview(state: GatewayState, sessionId: string, user: string): void {
  const hook = state.forceReviewFn;
  if (!hook) return;
  void Promise.resolve()
    .then(() => hook({ user, signal: state.reviewCtrl.signal, sessionId }))
    .catch(() => { /* best-effort */ });
}

export function closeReviews(state: GatewayState): void {
  state.reviewCtrl.abort();
}
