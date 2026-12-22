// Per-run scope carried through async context (node:async_hooks). The delivery target and
// the approver are per-run state but tools are built once at startup: a shared object was
// overwritten by each run, so a routine tick could hijack a user turn's delivery.
import type { ModelMessage } from "ai";
import { VIEW_RULES_END } from "../view/rules.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { UsageOrigin } from "../usage/ledger.js";
import type { SendRef } from "./send-message.js";
import type { AskRef } from "./ask-user.js";
import type { ReactRef } from "./send-message.js";
import type { ApprovalRecovery, PreApprover } from "./context/context.js";
import type { ApprovalChoice } from "./policy.js";
import type { ModelCapabilities } from "../llm/provider.js";
import { ToolBlockedError } from "./gate.js";

export interface ViewRef {
  fn?: (view: { title: string; code: string; format: "html" | "svg" }) => void | Promise<void>;
}

export interface ResumedApproval {
  tool: string;
  args: unknown;
  context: string;
  answer: Exclude<ApprovalChoice, "no">;
  used: boolean;
}

interface RunState {
  owner: symbol;
  cleanups: Set<() => void>;
}

interface RunScope {
  sendRef: SendRef;
  /** A routine/subagent scope omits it. */
  askRef?: AskRef;
  voice?: import("../gateway/call/channel-state.js").VoiceChannel;
  setCallWaiting?: (waiting: boolean) => void;
  reactRef?: ReactRef;
  viewRef?: ViewRef;
  approver?: PreApprover;
  toolCall?: ApprovalRecovery["call"];
  resumedApproval?: ResumedApproval;
  sessionId?: string;
  /** Chat session this run works for (the bound session of a routine, or the turn's own). */
  chatSessionId?: string;
  /** Named model profile this run works with; absent = the default model. */
  modelProfile?: string;
  /** Input modalities of the model actually chosen for this run. */
  capabilities?: ModelCapabilities;
  routineName?: string;
  routineReport?: import("../routine/sessions.js").RoutineReport;
  signal?: AbortSignal;
  /** Marks this run as a computer user so the on-screen indicator stays on for the whole turn. */
  computerTurn?: { used: boolean };
  viewRulesInContext?: boolean;
  /** True when the run cannot reach the human: approvals are denied. */
  nonInteractive?: boolean;
  /** True for a worker subagent scope: todo notices and automated deliveries stay marked worker. */
  worker?: boolean;
  /** Explicit relay cache identity for background/side work whose own runId must stay unique.
   *  Independent from sessionId/chatSessionId used for browser tabs, approvals and delivery. */
  providerSessionKey?: string;
  /** Optional override for usage attribution (review, compaction, classification). */
  usageOrigin?: UsageOrigin;
  /** One-shot markers: a hint is delivered once per run, not on every call. */
  once?: Set<string>;
}

const storage = new AsyncLocalStorage<RunScope>();
const runStorage = new AsyncLocalStorage<RunState>();

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null && typeof value === "object" && typeof (value as { then?: unknown }).then === "function";
}

function runScoped<T>(scope: RunScope, fn: () => T): T {
  const state: RunState = { owner: Symbol("run"), cleanups: new Set() };
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    const cleanups = [...state.cleanups];
    state.cleanups.clear();
    for (const cleanup of cleanups) cleanup();
  };
  let result: T;
  try {
    result = storage.run(scope, () => runStorage.run(state, fn));
  } catch (error) {
    finish();
    throw error;
  }
  if (isPromiseLike(result)) {
    return Promise.resolve(result).then(
      (value) => { finish(); return value; },
      (error: unknown) => { finish(); throw error; },
    ) as unknown as T;
  }
  finish();
  return result;
}

export function withRunScope<T>(scope: RunScope, fn: () => T): T {
  return runScoped(scope, fn);
}

export function currentRunOwner(): symbol | undefined {
  return runStorage.getStore()?.owner;
}

export function onRunEnd(cleanup: () => void): void {
  runStorage.getStore()?.cleanups.add(cleanup);
}

export interface WorkerScopeOptions {
  runId?: string;
  profile?: string;
  chatSessionId?: string;
  approver?: PreApprover;
  signal?: AbortSignal;
  capabilities?: ModelCapabilities;
}

/** Worker subagent scope: own run identity and fresh delivery state, but approvals and
 *  handoff stay possible through the parent chat session and its approver. */
export function withWorkerScope<T>(fn: () => Promise<T>, opts: WorkerScopeOptions = {}): Promise<T> {
  const cur = storage.getStore();
  const capabilities = opts.capabilities ?? cur?.capabilities;
  const scope: RunScope = {
    sendRef: { used: false, silent: false },
    ...(opts.runId !== undefined ? { sessionId: opts.runId } : cur?.sessionId !== undefined ? { sessionId: cur.sessionId } : {}),
    ...(opts.chatSessionId !== undefined && opts.chatSessionId.trim() !== ""
      ? { chatSessionId: opts.chatSessionId.trim() }
      : cur?.chatSessionId !== undefined ? { chatSessionId: cur.chatSessionId } : {}),
    ...(opts.profile !== undefined
      ? opts.profile !== "" ? { modelProfile: opts.profile } : {}
      : cur?.modelProfile !== undefined ? { modelProfile: cur.modelProfile } : {}),
    ...(capabilities !== undefined ? { capabilities: { ...capabilities } } : {}),
    ...(opts.approver !== undefined ? { approver: opts.approver } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    worker: true,
  };
  return runScoped(scope, fn);
}

/** No approver and no question target: an operation that would ask is denied.
 *  gives the run its own identity (its own browser tab); without it the
 *  parent conversation's id is carried, which is right for routines and wrong here. */
export function withNonInteractiveScope<T>(
  fn: () => Promise<T>,
  runId?: string,
  profile?: string,
  capabilities?: ModelCapabilities,
): Promise<T> {
  const cur = storage.getStore();
  const effective = capabilities ?? cur?.capabilities;
  const scope: RunScope = {
    // Fresh delivery state: the parent turn may close (or have closed) while this run works.
    sendRef: { used: false, silent: false },
    ...(runId !== undefined ? { sessionId: runId } : cur?.sessionId !== undefined ? { sessionId: cur.sessionId } : {}),
    ...(cur?.chatSessionId !== undefined ? { chatSessionId: cur.chatSessionId } : {}),
    ...(profile !== undefined
      ? profile !== "" ? { modelProfile: profile } : {}
      : cur?.modelProfile !== undefined ? { modelProfile: cur.modelProfile } : {}),
    ...(effective !== undefined ? { capabilities: { ...effective } } : {}),
    nonInteractive: true,
  };
  return runScoped(scope, fn);
}

export function currentRunScope(): RunScope | undefined {
  return storage.getStore();
}

/** Runs a model call attributed to a fixed origin without changing the rest of the scope. */
export function withUsageOrigin<T>(origin: UsageOrigin, fn: () => T): T {
  const current = storage.getStore();
  if (current !== undefined) return storage.run({ ...current, usageOrigin: origin }, fn);
  return runScoped({ sendRef: { used: false, silent: false }, usageOrigin: origin }, fn);
}

/** Runs a side call under a fixed relay cache identity without changing the scope's delivery
 *  target, approvals or run identity. With no active scope it gets the same minimal scope
 *  `withUsageOrigin` creates, plus the stable cache key. */
export function withProviderSessionKey<T>(key: string | undefined, fn: () => T): T {
  const value = key?.trim();
  if (value === undefined || value === "") return fn();
  const current = storage.getStore();
  if (current !== undefined) return storage.run({ ...current, providerSessionKey: value }, fn);
  return runScoped({ sendRef: { used: false, silent: false }, providerSessionKey: value }, fn);
}

/** Re-enters the current run scope from an async boundary that lost it (for example a
 *  worker message handler running inner codemode tool calls). */
export function snapshotRunScope(): <T>(fn: () => T) => T {
  const store = storage.getStore();
  const runStore = runStorage.getStore();
  return function runSnapshotted<T>(fn: () => T): T {
    const enter = (): T => (runStore === undefined ? fn() : runStorage.run(runStore, fn));
    return store === undefined ? enter() : storage.run(store, enter);
  };
}

function serializedOutput(output: unknown): string {
  try {
    return JSON.stringify(output) ?? "";
  } catch {
    return "";
  }
}

/** A single turn can make several model calls, each with a different tool history. */
export function updateViewContext(messages: readonly ModelMessage[]): void {
  const scope = storage.getStore();
  if (!scope) return;
  scope.viewRulesInContext = messages.some((message) =>
    message.role === "tool" && message.content.some((part) => {
      if (part.type !== "tool-result" || part.toolName !== "widget") return false;
      const output = serializedOutput(part.output);
      return output.includes("# Widgets") && output.includes(VIEW_RULES_END);
    }),
  );
}

const statusActions: Readonly<Record<string, readonly string[]>> = {
  delegate_task: ["tail", "list"],
  process_manage: ["list", "poll", "log"],
  routine: ["list", "get_state", "log"],
  todo: ["list", "get", "notify"],
  sessions: ["list"],
};

export function turnClosed(ref: SendRef | undefined): boolean {
  return ref?.used === true || ref?.silent === true;
}

export function assertTurnOpen(name: string, input: unknown): void {
  if (!turnClosed(currentRunScope()?.sendRef)) return;
  const action = (input as { action?: string } | null | undefined)?.action ??
    (name === "routine" || name === "todo" || name === "sessions" ? "list" : undefined);
  if (action !== undefined && statusActions[name]?.includes(action)) return;
  throw new ToolBlockedError("policy-blocked", name, "The turn is already closed");
}
