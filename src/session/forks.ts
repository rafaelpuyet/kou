import { stepCountIs, streamText } from "ai";
import { collectOnce, declaredTools, resolveLoopTimeout, runCompactor, watchModelResult } from "../llm/loop.js";
import { backgroundEvidence, toModelMessages as replay, toTranscriptMessage } from "../llm/messages.js";
import { openModelRun } from "../llm/native/client.js";
import type { LanguageModel, ModelMessage, Tool } from "ai";
import type { TranscriptMessage } from "./store.js";

const FORK_TIMEOUT_MIN_MS = 20_000;
const FORK_TIMEOUT_MAX_MS = 90_000;
const FORK_TIMEOUT_DEFAULT_MS = 60_000;
const UNATTENDED_SILENCE_MS = 900_000;

class ForkTimeoutError extends Error {
  constructor(ms: number) {
    super(`fork timed out after ${ms}ms`);
    this.name = "ForkTimeoutError";
  }
}

export interface ForkOptions {
  system?: string;
  prefix?: ModelMessage[];
  reasoning?: Parameters<typeof streamText>[0]["reasoning"];
  activeTools?: Record<string, Tool>;
  onToolStep?: (messages: TranscriptMessage[]) => Promise<void>;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  model?: LanguageModel;
  maxOutputTokens?: number;
  /** Window of the model, when its profile declares one. */
  contextWindow?: number | undefined;
  /** Tool-calling steps before stopping; default 1 (a single model call), enough for the journal
   * fork. The subagent sets a real budget so it can use its tools, see results and report. */
  maxSteps?: number;
  /** Nobody waits for it: long silent thinking is not cut, and the last step answers instead of calling a tool. */
  unattended?: boolean;
}

export interface ForkResult {
  text: string;
  finishReason: string;
}

/** 0 means no deadline; the caller keeps its own abort signal. */
export function clampForkTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return FORK_TIMEOUT_DEFAULT_MS;
  if (!Number.isFinite(timeoutMs)) return FORK_TIMEOUT_DEFAULT_MS;
  if (timeoutMs <= 0) return 0;
  return Math.min(FORK_TIMEOUT_MAX_MS, Math.max(FORK_TIMEOUT_MIN_MS, Math.floor(timeoutMs)));
}

function cloneMessages(messages: TranscriptMessage[]): TranscriptMessage[] {
  return messages.map((m) => ({ ...m }));
}

/** Local `DD-MM-YYYY` seal from an ISO `at`; empty when there is no valid time, so the fork hands
 * the summarizer dates it can place in time. */
const localDate = (at?: string): string => {
  if (at === undefined) return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${d.getFullYear()}`;
};

/** Folded out of `messages`: the SDK rejects a system role alongside a `system` option. */
function toModelMessages(clone: TranscriptMessage[]): { messages: ModelMessage[]; system: string } {
  const out: ModelMessage[] = [];
  const system: string[] = [];
  for (const m of clone) {
    const evidence = backgroundEvidence(m);
    if (evidence !== undefined) {
      const stamp = localDate(m.at);
      out.push({ role: "assistant", content: `${stamp === "" ? "" : `[${stamp}] `}${evidence}` });
    } else if (m.role === "system") {
      system.push(m.content);
    } else if (m.role === "user") {
      const stamp = localDate(m.at);
      out.push({ role: "user", content: `${stamp === "" ? "" : `[${stamp}] `}${m.content}` });
    } else if (m.role === "assistant") {
      const stamp = localDate(m.at);
      out.push({ role: "assistant", content: `${stamp === "" ? "" : `[${stamp}] `}${m.content}` });
    } else {
      out.push({ role: "user", content: `[tool${m.name ? `:${m.name}` : ""}] ${m.content}` });
    }
  }
  return { messages: out, system: system.join("\n\n") };
}

function resolveModel(provided: LanguageModel | undefined): LanguageModel {
  if (provided === undefined) throw new Error("fork requires a model");
  return provided;
}

function withTimeout(signal: AbortSignal | undefined, ms: number): {
  signal: AbortSignal;
  cancel: () => void;
} {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = ms > 0
    ? setTimeout(() => {
        controller.abort(new ForkTimeoutError(ms));
      }, ms)
    : undefined;
  timer?.unref?.();
  return {
    signal: controller.signal,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/** Executes an ephemeral fork with generateText over cloned messages. */
export async function fork(
  cloneMessagesInput: TranscriptMessage[],
  opts: ForkOptions = {},
): Promise<ForkResult> {
  const clone = cloneMessages(cloneMessagesInput);
  const timeoutMs = clampForkTimeout(opts.timeoutMs);
  const model = resolveModel(opts.model);

  const { signal, cancel } = withTimeout(opts.abortSignal, timeoutMs);
  const { firstChunkMs, chunkMs, stepMs } = resolveLoopTimeout();
  const maxSteps = Math.max(1, Math.floor(opts.maxSteps ?? 1));
  const limits = opts.unattended ? { firstChunkMs: UNATTENDED_SILENCE_MS, chunkMs: UNATTENDED_SILENCE_MS, stepMs } : { firstChunkMs, chunkMs, stepMs };
  const watchdog = new AbortController();
  const abortSignal = AbortSignal.any([signal, watchdog.signal]);
  try {
    const { messages, system: cloneSystem } = opts.onToolStep
      ? { messages: replay(clone), system: "" }
      : toModelMessages(clone);
    const system = [opts.system ?? "", cloneSystem].filter((s) => s.trim() !== "").join("\n\n");
    const compactor = opts.prefix !== undefined || maxSteps === 1 ? undefined : runCompactor({
      model,
      ...(system.trim() !== "" ? { system } : {}),
      tools: opts.activeTools,
      contextWindow: opts.contextWindow,
      ...(opts.reasoning !== undefined ? { reasoning: opts.reasoning } : {}),
    }, abortSignal);
    const { providerOptions, onEnd } = openModelRun();
    const pending = streamText({
      providerOptions,
      model,
      ...(system.trim() !== "" ? { system } : {}),
      messages: opts.prefix === undefined ? messages : [...opts.prefix, ...messages],
      tools: opts.prefix === undefined || opts.activeTools === undefined
        ? opts.activeTools
        : declaredTools(opts.activeTools),
      ...(opts.prefix !== undefined && opts.activeTools !== undefined ? { toolChoice: "none" } : {}),
      ...(opts.reasoning !== undefined ? { reasoning: opts.reasoning } : {}),
      onStepFinish: async (step) => {
        if (opts.onToolStep && step.toolCalls.length) {
          await opts.onToolStep(step.response.messages.map(toTranscriptMessage));
        }
      },
      stopWhen: stepCountIs(maxSteps),
      prepareStep: async (step) => ({
        ...(await compactor?.prepareStep(step)),
        ...(opts.unattended && maxSteps > 1 && step.stepNumber === maxSteps - 1 ? { toolChoice: "none" as const } : {}),
      }),
      // Inside the shared retry chain (fork-chain.ts): the SDK's default retries would multiply it.
      maxRetries: 0,
      ...(opts.maxOutputTokens !== undefined ? { maxOutputTokens: opts.maxOutputTokens } : {}),
      abortSignal,
    });
    const result = await collectOnce(watchModelResult(pending, watchdog, { ...limits, busy: compactor?.busy, onEnd }));
    return {
      text: result.text,
      finishReason: result.finishReason,
    };
  } finally {
    cancel();
  }
}
