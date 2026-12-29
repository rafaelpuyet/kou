// Minimal stateless loop. Every model path streams and shares the same watchdogs, including the
// once-style calls used by forks, reviews and classifiers.
import { stepCountIs, streamText } from "ai";
import type { LanguageModelCallStartEvent, ModelMessage, ToolSet } from "ai";
import { isSilentToolProgress, toolProgress } from "../agent/tool-preview.js";
import type { LoopContext } from "../gateway/gateway.js";
import { INVALID_JSON } from "../tools/send-message.js";
import {
  boundTools,
  declaredTools,
  EMPTY_TOOL_RESPONSE_NUDGE,
  MAX_ITERATIONS_SUMMARY_REQUEST,
  resolveLoopTimeout,
  resolveMaxIterations,
} from "./loop-bounds.js";
import { watchModelStream } from "./loop-stream.js";
import { openModelRun } from "./native/client.js";
import { createRunCompactor } from "./run-compaction.js";

/** Shadows the result stream with a watched one that cuts silent calls through the abort controller. */
export function watchModelResult<T extends { stream: unknown }>(
  result: T,
  controller: AbortController,
  limits: Parameters<typeof watchModelStream>[1],
): T {
  const stream = watchModelStream(result.stream as AsyncIterable<unknown>, limits, (err) => controller.abort(err));
  Object.defineProperty(result, "stream", { value: stream, configurable: true, enumerable: false });
  return result;
}
type GenerateOpts = Parameters<typeof streamText>[0];

/** A delivery with broken JSON still reaches its tool, which then rejects the whole batch it came in. */
const repairToolCall: GenerateOpts["repairToolCall"] = async ({ toolCall }) =>
  toolCall.toolName === "send_message" ? { ...toolCall, input: JSON.stringify({ [INVALID_JSON]: toolCall.input }) } : null;

export interface LoopOptions {
  model: GenerateOpts["model"];
  messages: ModelMessage[];
  tools?: ToolSet;
  system?: string;
  abortSignal?: AbortSignal;
  stopWhen?: GenerateOpts["stopWhen"];
  onProgress?: (p: any) => void;
  onPhase?: LoopContext["onPhase"];
  onModelCall?: (request: LanguageModelCallStartEvent) => void;
  onStepMessages?: (messages: ModelMessage[]) => Promise<void>;
  onToolStart?: (call: { toolCallId: string; toolName: string; input: unknown }) => void;
  onToolEnd?: (output: { toolCallId: string; type: string; output?: unknown; error?: unknown }) => void;
  /** Force a tool (rescue calls: delivery must not be skipped). */
  toolChoice?: GenerateOpts["toolChoice"];
  /** Raised when a tool call was cut. */
  maxOutputTokens?: number;
  reasoning?: GenerateOpts["reasoning"];
  /** Window of the model, when its profile declares one. */
  contextWindow?: number | undefined;
  onActivity?: LoopContext["onActivity"];
  /** The run was summarized and continues from these messages. */
  onCompacted?: (messages: ModelMessage[]) => void;
}

/** Shared by every multi-step path. A call that cannot use tools has one step, and it is how summaries are made. */
export function runCompactor(opts: Omit<LoopOptions, "messages">, abortSignal: AbortSignal) {
  if (opts.tools === undefined || opts.toolChoice === "none") return undefined;
  return createRunCompactor({
    system: opts.system,
    tools: opts.tools,
    contextWindow: opts.contextWindow,
    abortSignal,
    onCompacted: opts.onCompacted,
    summarize: (messages, nudge) => runContinue({
      model: opts.model, messages, nudge, abortSignal,
      ...(opts.system !== undefined ? { system: opts.system } : {}),
      ...(opts.tools !== undefined ? { tools: opts.tools } : {}),
      ...(opts.reasoning !== undefined ? { reasoning: opts.reasoning } : {}),
      onPhase: opts.onPhase,
      onActivity: opts.onActivity,
    }),
  });
}

/** A finished answer collected from the stream: the only way to ask without showing it. */
export interface OnceResult {
  text: string;
  toolCalls: Awaited<ReturnType<typeof streamText>["toolCalls"]>;
  steps: Awaited<ReturnType<typeof streamText>["steps"]>;
  usage: Awaited<ReturnType<typeof streamText>["usage"]>;
  finishReason: Awaited<ReturnType<typeof streamText>["finishReason"]>;
}

export async function collectOnce(result: ReturnType<typeof streamText>): Promise<OnceResult> {
  for await (const part of result.stream) {
    void part;
  }
  return {
    text: await result.text,
    toolCalls: await result.toolCalls,
    steps: await result.steps,
    usage: await result.usage,
    finishReason: await result.finishReason,
  };
}

export async function runOnce(opts: LoopOptions): Promise<OnceResult> {
  const { toolMs, firstChunkMs, chunkMs, stepMs } = resolveLoopTimeout();
  const controller = new AbortController();
  const abortSignal = opts.abortSignal !== undefined ? AbortSignal.any([opts.abortSignal, controller.signal]) : controller.signal;
  const compactor = runCompactor(opts, abortSignal);
  const { providerOptions, onEnd } = openModelRun();
  const result = streamText({
    providerOptions,
    ...(compactor !== undefined ? { prepareStep: compactor.prepareStep } : {}),
    model: opts.model,
    messages: opts.messages,
    onStepFinish: async step => opts.onStepMessages?.(step.response.messages),
    tools: boundTools(opts.tools, toolMs),
    system: opts.system,
    abortSignal,
    stopWhen: opts.stopWhen ?? stepCountIs(resolveMaxIterations()),
    // `maxRetries: 0`: the shared chain owns the retries.
    maxRetries: 0,
    repairToolCall,
    onLanguageModelCallStart: (request) => {
      opts.onModelCall?.(request);
    },
    onToolExecutionStart: ({ toolCall }) => {
      opts.onToolStart?.(toolCall);
    },
    onToolExecutionEnd: ({ toolOutput }) => {
      opts.onToolEnd?.(toolOutput);
    },
    ...(opts.maxOutputTokens !== undefined ? { maxOutputTokens: opts.maxOutputTokens } : {}),
    ...(opts.reasoning !== undefined ? { reasoning: opts.reasoning } : {}),
  });
  return collectOnce(watchModelResult(result, controller, { firstChunkMs, chunkMs, stepMs, busy: compactor?.busy, onEnd }));
}

/** Drains a streamed result the way generateText would, throwing on provider error parts; shared by the rescue calls. */
async function drainStream(
  result: ReturnType<typeof streamText>,
  onActivity?: () => void,
): Promise<{ text: string; messages: ModelMessage[]; finishReason: string; outputTokens: number }> {
  let text = "";
  let outputTokens = 0;
  let error: unknown = null;
  try {
    for await (const part of result.stream) {
      onActivity?.();
      const p = part as { type: string; text?: string; error?: unknown; usage?: { outputTokens?: number } };
      if (p.type === "finish-step") outputTokens += p.usage?.outputTokens ?? 0;
      if (p.type === "text-delta" && typeof p.text === "string") text += p.text;
      else if (p.type === "error" && error === null) error = p.error ?? new Error("stream error");
    }
  } catch (err) {
    error = error ?? err;
  }
  let messages: ModelMessage[] = [];
  let finishReason = "stop";
  try {
    messages = (await result.responseMessages) as unknown as ModelMessage[];
    finishReason = await result.finishReason;
  } catch (err) {
    error = error ?? err;
  }
  if (error !== null && error !== undefined) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  return { text, messages, finishReason, outputTokens };
}

/** Summary call that cannot act, after the iteration cap; streamed. */
export async function runWrapUp(opts: {
  model: GenerateOpts["model"];
  messages: ModelMessage[];
  system?: string;
  tools?: ToolSet;
  abortSignal?: AbortSignal;
  onPhase?: LoopOptions["onPhase"];
  onActivity?: LoopContext["onActivity"];
  onModelCall?: LoopOptions["onModelCall"];
  reasoning?: GenerateOpts["reasoning"];
}): Promise<string> {
  const result = streamOnce({
    model: opts.model,
    messages: [...opts.messages, { role: "user", content: MAX_ITERATIONS_SUMMARY_REQUEST }],
    ...(opts.tools !== undefined ? { tools: declaredTools(opts.tools), toolChoice: "none" as const } : {}),
    ...(opts.system !== undefined ? { system: opts.system } : {}),
    ...(opts.abortSignal !== undefined ? { abortSignal: opts.abortSignal } : {}),
    ...(opts.reasoning !== undefined ? { reasoning: opts.reasoning } : {}),
    onPhase: opts.onPhase,
    onModelCall: opts.onModelCall,
    stopWhen: stepCountIs(1),
  });
  return (await drainStream(result, opts.onActivity)).text;
}

/** Follow-up when the model returned empty text after tool work. Streamed, same watchdog reason. */
export async function runContinue(opts: {
  model: GenerateOpts["model"];
  messages: ModelMessage[];
  system?: string;
  tools?: ToolSet;
  abortSignal?: AbortSignal;
  onPhase?: LoopOptions["onPhase"];
  onActivity?: LoopContext["onActivity"];
  onModelCall?: LoopOptions["onModelCall"];
  nudge?: string;
  reasoning?: GenerateOpts["reasoning"];
}): Promise<{ text: string; messages: ModelMessage[]; finishReason: string; outputTokens: number }> {
  const result = streamOnce({
    model: opts.model,
    messages: [...opts.messages, { role: "user", content: opts.nudge ?? EMPTY_TOOL_RESPONSE_NUDGE }],
    ...(opts.system !== undefined ? { system: opts.system } : {}),
    ...(opts.tools !== undefined ? { tools: declaredTools(opts.tools), toolChoice: "none" as const } : {}),
    ...(opts.abortSignal !== undefined ? { abortSignal: opts.abortSignal } : {}),
    ...(opts.reasoning !== undefined ? { reasoning: opts.reasoning } : {}),
    onPhase: opts.onPhase,
    onModelCall: opts.onModelCall,
  });
  return drainStream(result, opts.onActivity);
}

export function streamOnce(opts: LoopOptions): ReturnType<typeof streamText> {
  const onProgress = opts.onProgress;
  const { toolMs, firstChunkMs, chunkMs, stepMs } = resolveLoopTimeout();
  // The watchdog must abort the provider call it cuts; the caller's signal (user interrupt, inactivity abort) still reaches the SDK.
  const controller = new AbortController();
  const abortSignal =
    opts.abortSignal !== undefined ? AbortSignal.any([opts.abortSignal, controller.signal]) : controller.signal;
  const compactor = runCompactor(opts, abortSignal);
  const { providerOptions, onEnd } = openModelRun();
  const result = streamText({
    providerOptions,
    ...(compactor !== undefined ? { prepareStep: compactor.prepareStep } : {}),
    model: opts.model,
    messages: opts.messages,
    tools: boundTools(opts.tools, toolMs),
    system: opts.system,
    abortSignal,
    stopWhen: opts.stopWhen ?? stepCountIs(resolveMaxIterations()),
    // No SDK watchdogs: kou owns them (watchModelStream), because the SDK's reset on reasoning
    // deltas would never cut a call that only emits those. Same maxRetries reason as runOnce.
    maxRetries: 0,
    repairToolCall,
    ...(opts.toolChoice !== undefined ? { toolChoice: opts.toolChoice } : {}),
    ...(opts.maxOutputTokens !== undefined ? { maxOutputTokens: opts.maxOutputTokens } : {}),
    ...(opts.reasoning !== undefined ? { reasoning: opts.reasoning } : {}),
    onLanguageModelCallStart: (request) => {
      opts.onModelCall?.(request);
      opts.onPhase?.("thinking");
    },
    onToolExecutionStart: ({ toolCall }) => {
      opts.onToolStart?.(toolCall);
      opts.onPhase?.("tool", toolCall.toolName);
    },
    onToolExecutionEnd: ({ toolOutput }) => {
      opts.onToolEnd?.(toolOutput);
    },
    onStepFinish: async (step) => {
      if (opts.onStepMessages && step.toolCalls.length) await opts.onStepMessages(step.response.messages);
      if (!onProgress) return;
      for (const call of step.toolCalls ?? []) {
        if (isSilentToolProgress(call.toolName)) continue;
        const result = step.toolResults?.find((entry) => entry.toolCallId === call.toolCallId);
        onProgress(toolProgress(call.toolName, call.input, result?.output));
      }
    },
  });
  // Shadow the `stream` getter so every consumer reads through the watchdog unchanged.
  return watchModelResult(result, controller, { firstChunkMs, chunkMs, stepMs, busy: compactor?.busy, onEnd });
}
