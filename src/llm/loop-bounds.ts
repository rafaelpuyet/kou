import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolSet } from "ai";
import { env, processEnv } from "../env.js";
import { assertTurnOpen, currentRunScope } from "../tools/run-scope.js";
import { isAsyncIterable } from "./loop-stream.js";

/** Spellings that mean "no cap": the words, plus the "off" numbers zero and negative one. */
const NO_CAP_WORDS = new Set(["none", "null", "unlimited", "infinite", "infinity", "inf", "∞"]);

/** Default iteration cap; KOU_MAX_ITERATIONS overrides it ("unlimited"/"inf"/"0"/"-1" mean no cap). */
export const MAX_ITERATIONS_DEFAULT = 500;

export const MAX_ITERATIONS_SUMMARY_REQUEST =
  "You've reached the maximum number of tool-calling iterations allowed. Please provide a final response " +
  "summarizing what you've found and accomplished so far, without calling any more tools.";

export const EMPTY_TOOL_RESPONSE_NUDGE =
  "You just executed tool calls but returned an empty response. Please process the tool results above and continue with the task.";

export const CONTINUATION_NUDGE =
  "Your turn is still open. Finish and verify your work, then close the turn with one `send_message` call. " +
  "Deliver the complete result in up to four bubbles. If there is nothing to send, use one bubble with `[SILENT]`.";

export function resolveMaxIterations(overrides: NodeJS.ProcessEnv = processEnv()): number {
  const raw = (overrides["KOU_MAX_ITERATIONS"] ?? env.maxIterations ?? "").trim().toLowerCase();
  if (raw === "") return MAX_ITERATIONS_DEFAULT;
  if (NO_CAP_WORDS.has(raw) || raw === "0" || raw === "-1") {
    return Number.MAX_SAFE_INTEGER;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : MAX_ITERATIONS_DEFAULT;
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;

/** Per-operation timeouts (ms), env-overridable: a hung tool or stalled stream would block the
 * turn forever. `toolMs` is enforced by `boundTools`, not the SDK: a tool may ignore the SDK's signal. */
export const DEFAULT_TOOL_TIMEOUT_MS = 180_000;
const DEFAULT_STEP_TIMEOUT_MS = 1_800_000;
/** Silence between content chunks: any received token resets it, however slow the model writes. */
export const DEFAULT_CHUNK_TIMEOUT_MS = 60_000;
/** First content token deadline: a loaded provider is slow to start, and cutting it loses the wait and the tokens. */
export const DEFAULT_FIRST_CHUNK_TIMEOUT_MS = 180_000;

function envMs(key: string, centralized: string | undefined, fallback: number, overrides: NodeJS.ProcessEnv): number {
  const n = Number.parseInt(overrides[key] ?? centralized ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function resolveLoopTimeout(overrides: NodeJS.ProcessEnv = processEnv()): {
  toolMs: number;
  stepMs: number;
  chunkMs: number;
  firstChunkMs: number;
} {
  return {
    toolMs: envMs("KOU_TOOL_TIMEOUT_MS", env.toolTimeoutMs, DEFAULT_TOOL_TIMEOUT_MS, overrides),
    stepMs: envMs("KOU_STEP_TIMEOUT_MS", undefined, DEFAULT_STEP_TIMEOUT_MS, overrides),
    chunkMs: envMs("KOU_CHUNK_TIMEOUT_MS", env.chunkTimeoutMs, DEFAULT_CHUNK_TIMEOUT_MS, overrides),
    firstChunkMs: envMs("KOU_FIRST_CHUNK_TIMEOUT_MS", env.firstChunkTimeoutMs, DEFAULT_FIRST_CHUNK_TIMEOUT_MS, overrides),
  };
}

interface BoundCall {
  signal: AbortSignal;
  /** Runs a wait for a person outside the per-operation limit. */
  untimed<T>(wait: () => Promise<T>): Promise<T>;
}

const boundCalls = new AsyncLocalStorage<BoundCall>();

/** The bounded tool call this code runs in, if any. */
export function currentBoundCall(): BoundCall | undefined {
  return boundCalls.getStore();
}

/** Runs `run` as a bounded call: `currentBoundCall` inside it returns `call`. */
export function runBoundCall<T>(call: BoundCall, run: () => T): T {
  return boundCalls.run(call, run);
}

/** A deadline that stops while someone is being waited for, along with any deadline around it. */
export function pausableLimit(ms: number, onExpire: () => void): {
  untimed: BoundCall["untimed"];
  pausedMs: () => number;
  clear: () => void;
} {
  const outer = currentBoundCall();
  let armedAt = Date.now();
  let timer = setTimeout(onExpire, ms);
  let remaining = ms;
  let paused = 0;
  let waits = 0;
  let cleared = false;
  return {
    async untimed(wait) {
      if (waits++ === 0) {
        clearTimeout(timer);
        remaining = Math.max(0, remaining - (Date.now() - armedAt));
        armedAt = Date.now();
      }
      try {
        return await (outer?.untimed(wait) ?? wait());
      } finally {
        if (--waits === 0) {
          paused += Date.now() - armedAt;
          armedAt = Date.now();
          if (!cleared) timer = setTimeout(onExpire, remaining);
        }
      }
    },
    pausedMs: () => paused,
    clear() {
      cleared = true;
      clearTimeout(timer);
    },
  };
}

/** Applies the per-operation cap without touching the tool's contract; a streaming tool keeps its AsyncIterable shape, the cap cuts the iteration. */
function boundTool(name: string, rawTool: ToolSet[string], ms: number): ToolSet[string] {
  const execute = (rawTool as { execute?: unknown }).execute;
  if (typeof execute !== "function") return rawTool;
  const run = execute as (input: unknown, options: unknown) => unknown;
  const executeBound = (input: unknown, options: { abortSignal?: AbortSignal }) => {
    if (name !== "send_message") assertTurnOpen(name, input);
    if (name === "call" || (name === "clarify" && currentRunScope()?.askRef?.fn !== undefined)) return run(input, options);
    const controller = new AbortController();
    const external = options.abortSignal;
    const forward = (): void => controller.abort(external?.reason);
    if (external?.aborted === true) forward();
    else external?.addEventListener("abort", forward, { once: true });
    const cleanup = (): void => {
      limit.clear();
      external?.removeEventListener("abort", forward);
    };
    let expire!: (err: Error) => void;
    const deadline = new Promise<never>((_, reject) => { expire = reject; });
    deadline.catch(() => undefined);
    const limit = pausableLimit(ms, () => {
      const err = new Error(`tool ${name} exceeded the ${ms} ms per-operation limit`);
      controller.abort(err);
      expire(err);
    });
    const call: BoundCall = { signal: controller.signal, untimed: limit.untimed };
    let result: unknown;
    try {
      result = boundCalls.run(call, () => run(input, { ...options, abortSignal: controller.signal }));
    } catch (err) {
      cleanup();
      return Promise.reject(err);
    }
    if (isAsyncIterable(result)) {
      return (async function* () {
        const iterator = result[Symbol.asyncIterator]();
        let finished = false;
        try {
          while (true) {
            const next = await Promise.race([boundCalls.run(call, () => iterator.next()), deadline]);
            if (next.done === true) {
              finished = true;
              return;
            }
            yield next.value;
          }
        } finally {
          cleanup();
          if (!finished) {
            try {
              void Promise.resolve(iterator.return?.()).catch(() => undefined);
            } catch {
              // best-effort cleanup
            }
          }
        }
      })();
    }
    const running = Promise.resolve(result as PromiseLike<unknown>);
    running.catch(() => undefined);
    return Promise.race([running, deadline]).finally(cleanup);
  };
  return {
    ...rawTool,
    execute: (input: unknown, options: { abortSignal?: AbortSignal } = {}) => {
      const pending = name === "send_message" ? undefined : currentRunScope()?.sendRef.pending;
      if (pending === undefined) return executeBound(input, options);
      return (async function* () {
        await pending;
        options.abortSignal?.throwIfAborted();
        const result = executeBound(input, options);
        if (isAsyncIterable(result)) yield* result;
        else yield await result;
      })();
    },
  } as ToolSet[string];
}

/** The same declarations with nothing to run: the tools open the cached prefix, so a call that must
 *  not act still sends them. */
export function declaredTools(tools: ToolSet): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [name, { ...tool, execute: undefined }]),
  ) as ToolSet;
}

export function boundTools(tools: ToolSet | undefined, ms: number): ToolSet | undefined {
  if (tools === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(tools).map(([name, t]) => [name, boundTool(name, t, ms)]),
  ) as ToolSet;
}

/** KOU_APPROVAL_TIMEOUT_MS wins, then the caller's value, then the default. */
export function approvalTimeoutMs(
  fallback: number = DEFAULT_APPROVAL_TIMEOUT_MS,
  overrides: NodeJS.ProcessEnv = processEnv(),
): number {
  const n = Number.parseInt(overrides["KOU_APPROVAL_TIMEOUT_MS"] ?? env.approvalTimeoutMs ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
