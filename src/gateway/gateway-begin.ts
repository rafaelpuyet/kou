import { randomUUID } from "node:crypto";
import { log } from "../logger.js";
import { TurnCheckpointController } from "../session/turn-checkpoints.js";
import type { TurnCheckpoint } from "../session/turn-checkpoints.js";
import type { TranscriptMessage } from "../session/index.js";
import type { CompactionJob } from "../agent/preflight.js";
import { SUBAGENT_MESSAGE_NAME } from "../subagents/delivery.js";
import type { Channel, Incoming, Outgoing, TurnPhase, TurnStatus } from "./channel.js";
import { isTurnInterrupted, TurnInactivityError, TurnLiveness } from "./turn-liveness.js";
import { classifyTurnError } from "./turn-error.js";
import type { LoopContext, BeforeTurn } from "./gateway-types.js";
import { startMetrics, writeMetrics } from "./gateway-metrics.js";
import type { GatewayState } from "./gateway-state.js";
import { compactAfterTurn, resolveSessionId, slot, traceEvent } from "./gateway-state.js";
import { executeTurn } from "./gateway-execute.js";
import {
  ServerShutdownInterrupt,
  SupersededInterrupt,
  turnFailedNotice,
  turnFailureReason,
  turnInactivityNotice,
  waitForTurn,
} from "./gateway-notices.js";

/** Takes the single-turn slot synchronously, so a queued turn cannot slip in. */
export async function begin(
  state: GatewayState,
  msg: Incoming,
  channel: Channel,
  beforeTurn?: BeforeTurn,
  shouldStart?: () => Promise<boolean>,
  resume?: TurnCheckpoint,
): Promise<Outgoing> {
  if (state.closed) throw new ServerShutdownInterrupt("[gateway] closed");
  const sessionId = resolveSessionId(state, msg.sessionId);
  if (msg.sessionId !== sessionId) msg = { ...msg, sessionId };
  const currentSlot = slot(state, sessionId);
  const ctrl = new AbortController();
  const signal = msg.signal === undefined ? ctrl.signal : AbortSignal.any([ctrl.signal, msg.signal]);
  currentSlot.inProgress = ctrl;
  const liveness = new TurnLiveness({ onTimeout: (err) => ctrl.abort(err) });
  const turnId = resume?.turnId ?? randomUUID();
  // The tagged subagent result is already in the transcript. This only wakes the parent.
  const userMessageStored = resume?.userMessageStored ?? msg.name !== SUBAGENT_MESSAGE_NAME;
  const userMessage: TranscriptMessage = {
    role: "user",
    content: msg.text,
    ...(msg.name !== undefined ? { name: msg.name } : {}),
  };
  let stored: Promise<void> | undefined;
  const preface: TranscriptMessage | undefined = msg.preface && { role: "user", ...msg.preface };
  if (resume === undefined && userMessageStored && beforeTurn === undefined) {
    if (preface !== undefined) currentSlot.unrecorded.push({ message: preface, stored: () => undefined });
    stored = new Promise((resolve) => currentSlot.unrecorded.push({ message: userMessage, stored: resolve }));
  }
  // A live call (voice) never leaves a checkpoint: it is cut on shutdown and stays chat.
  const eligible = msg.channel !== "call" && msg.voice === undefined && msg.name !== "voice";
  const checkpoint =
    state.turnStore === undefined || !eligible
      ? undefined
      : new TurnCheckpointController(
          state.turnStore,
          resume ?? {
            version: 1,
            turnId,
            owner: "chat",
            sessionId,
            channel: msg.channel,
            user: msg.user,
            id: msg.id,
            text: msg.text,
            ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
            ...(msg.replyTo !== undefined ? { replyTo: msg.replyTo } : {}),
            ...(msg.replyContent !== undefined ? { replyContent: msg.replyContent } : {}),
            ...(msg.todo !== undefined ? { todo: msg.todo } : {}),
            ...(msg.name !== undefined ? { name: msg.name } : {}),
            userMessageStored,
            calls: [],
          },
        );
  if (resume !== undefined) checkpoint?.markResumed();
  if (checkpoint !== undefined) state.activeCheckpoints.set(sessionId, checkpoint);
  const metricsPath = state.metricsPath;
  const metrics = metricsPath === undefined ? undefined : startMetrics(turnId, msg);
  let compact: CompactionJob | undefined;
  const startCompaction = (): void => {
    if (compact !== undefined) compactAfterTurn(state, sessionId, compact);
  };
  const publish = (event: TurnStatus): void => {
    if (msg.name !== undefined || msg.channel === "call" || msg.voice?.connected) return;
    const payload: TurnStatus = { ...event, sessionId };
    for (const target of state.channels.values()) {
      try {
        target.turnStatus?.(payload);
      } catch {
        // A status is informational and other channels may still receive it.
      }
    }
  };
  let phase: TurnPhase = "thinking";
  let phaseDetail: string | undefined;
  let ended = false;
  const onPhase: NonNullable<LoopContext["onPhase"]> = (next, toolName) => {
    if (next === "tool" && toolName === "delegate_task") next = "subagent";
    if (ended || signal.aborted) return;
    const detail = (next === "tool" || next === "retrying") && toolName !== undefined && /^[a-z0-9_-]+$/i.test(toolName)
      ? toolName
      : undefined;
    if (next === phase && detail === phaseDetail) return;
    phase = next;
    phaseDetail = detail;
    publish({ turnId, state: "running", phase, ...(detail !== undefined ? { detail } : {}) });
  };
  const dropUnrecorded = (): void => {
    currentSlot.unrecorded = currentSlot.unrecorded.filter((item) => item.message !== userMessage && item.message !== preface);
  };
  const run = async (): Promise<Outgoing> => {
    let status: TurnStatus = { turnId, state: "done" };
    let skipped = false;
    let keepForResume = false;
    try {
      const pending = state.compactions.pending(sessionId);
      if (pending !== undefined) {
        liveness.pause();
        await waitForTurn(pending, signal);
        liveness.resume();
      }
      signal.throwIfAborted();
      if (shouldStart !== undefined && !await waitForTurn(shouldStart(), signal)) {
        skipped = true;
        dropUnrecorded();
        return { user: msg.user, channel: msg.channel, text: "", sessionId };
      }
      const { outgoing, end } = await executeTurn(state, msg, userMessage, userMessageStored, channel, signal, liveness, onPhase,
        (job) => { compact = job; }, () => publish({ turnId, state: "started", phase, sourceMessage: msg.id }),
        beforeTurn, metrics, checkpoint, resume);
      signal.throwIfAborted();
      if (end) {
        const reason = end === "limit" ? "The turn reached its round limit." : "The response could not be delivered.";
        status = { turnId, state: "failed", reason };
      }
      return outgoing;
    } catch (err) {
      const cause = signal.aborted ? signal.reason : err;
      if (cause instanceof SupersededInterrupt && msg.name === undefined) cause.stored = stored;
      else dropUnrecorded();
      if (metrics !== undefined) metrics.reason = isTurnInterrupted(signal) ? "interrupted" : "failed";
      status = { turnId, state: "failed", reason: turnFailureReason(cause) };
      // An orderly shutdown keeps the checkpoint: the turn resumes on the next boot, so the
      // push queue must not close it as failed.
      keepForResume = signal.aborted && signal.reason instanceof ServerShutdownInterrupt && checkpoint !== undefined;
      throw cause;
    } finally {
      ended = true;
      liveness.stop();
      if (state.activeCheckpoints.get(sessionId) === checkpoint) state.activeCheckpoints.delete(sessionId);
      if (checkpoint !== undefined) {
        if (keepForResume) checkpoint.keepForResume();
        else checkpoint.clear();
      }
      if (currentSlot.inProgress === ctrl) {
        currentSlot.inProgress = undefined;
        if (status.state === "done") startCompaction();
      }
      if (!skipped) {
        if (!keepForResume) publish(status);
        if (metricsPath !== undefined && metrics !== undefined) writeMetrics(metricsPath, metrics);
      }
    }
  };
  const work = run().catch(async (err: unknown) => {
    if (isTurnInterrupted(signal)) throw err;
    const detail = turnFailureReason(err);
    log.error(`[gateway] turn failed: ${detail}`);
    await traceEvent(state, "turn_end", `${msg.channel} ${msg.user}: error ${detail.slice(0, 200)}`);
    if (msg.name === undefined) {
      // The phone draws the failure as a card, with its buttons; a text-only channel
      // receives the usual notice.
      try {
        const source = { ...(msg.messageId === undefined ? {} : { userMessageId: msg.messageId }), sessionId };
        if (channel.error !== undefined) await channel.error(classifyTurnError(err), source);
        else await channel.send({
          user: msg.user,
          channel: msg.channel,
          sessionId,
          text: err instanceof TurnInactivityError ? turnInactivityNotice(err) : turnFailedNotice(detail),
          notice: true,
        });
      } catch (sendErr) {
        log.error(`[gateway] failure notice not delivered: ${turnFailureReason(sendErr)}`);
      }
    }
    if (currentSlot.last === finished) startCompaction();
    throw err;
  });
  const finished = work.then(
    () => undefined,
    () => undefined,
  );
  currentSlot.last = finished;
  return work;
}
