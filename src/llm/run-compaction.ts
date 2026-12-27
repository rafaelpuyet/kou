// Compaction between the steps of one run. A turn or a routine can call tools for hours, so the
// check at its edges is not enough: the context would grow until the model's own window.
import type { ModelMessage, PrepareStepFunction, ToolSet } from "ai";
import { log } from "../logger.js";
import { compactionLimit, healthyWindow } from "../session/context-window.js";
import { buildCompactionInstruction, isTruncatedSummary } from "../session/summary.js";
import { estimateTokens, estimateToolsTokens } from "../session/token-estimate.js";

const TAIL_TOKENS = 20_000;

const RUN_INSTRUCTION =
  "This run is still in progress and you will continue it from this summary plus its latest messages. " +
  "State what was asked and its limits in the original words. List what was already searched, read, tried or changed " +
  "with its result, including what failed or came back empty, so none of it is repeated. End with the next step.";

const CHECKPOINT =
  "[context checkpoint] The earlier part of this run was summarized to keep it going. These are your own notes, " +
  "not a new request. Continue from the next step without repeating what is already done.";

/** Encoded media is charged by the provider per item, never per character. */
function messageTokens(message: ModelMessage): number {
  return estimateTokens(JSON.stringify(message, (_key, value: unknown) =>
    value instanceof Uint8Array || (typeof value === "string" && value.length > 20_000 && !/\s/.test(value.slice(0, 2_000)))
      ? "[media]" : value));
}

const sum = (messages: readonly ModelMessage[]): number => messages.reduce((total, m) => total + messageTokens(m), 0);

const lastIndex = (messages: readonly ModelMessage[], match: (m: ModelMessage) => boolean): number => {
  let i = messages.length - 1;
  while (i >= 0 && !match(messages[i]!)) i--;
  return i;
};

/** Start of the tail kept word for word: whole rounds, so a tool result never loses its call. */
function tailStart(messages: readonly ModelMessage[], budget: number): number {
  let start = messages.length;
  let used = 0;
  for (let i = messages.length - 1; i > 0; i--) {
    used += messageTokens(messages[i]!);
    if (used > budget && start < messages.length) break;
    if (messages[i]!.role !== "tool") start = i;
  }
  return start;
}

export interface RunCompactorOptions {
  system?: string | undefined;
  tools?: ToolSet | undefined;
  contextWindow?: number | undefined;
  abortSignal?: AbortSignal | undefined;
  /** One tool-less call over the same prefix, so the summary reads it from the provider cache. */
  summarize: (messages: ModelMessage[], instruction: string) => Promise<{ text: string; finishReason: string }>;
  onCompacted?: ((messages: ModelMessage[]) => void) | undefined;
}

export function createRunCompactor(opts: RunCompactorOptions): { prepareStep: PrepareStepFunction<any, any>; busy: () => boolean } {
  const limit = compactionLimit(healthyWindow(opts.contextWindow));
  let busy = false;
  return {
    busy: () => busy,
    prepareStep: async ({ messages, steps }) => {
      const usage = steps.at(-1)?.usage;
      const lastCall = lastIndex(messages, (m) => m.role !== "tool");
      const used = usage?.inputTokens !== undefined && usage.inputTokens > 0
        ? usage.inputTokens + (usage.outputTokens ?? 0) + sum(messages.slice(lastCall + 1))
        : estimateTokens(opts.system) + estimateToolsTokens(opts.tools) + sum(messages);
      if (used < limit) return undefined;
      let start = tailStart(messages, Math.min(TAIL_TOKENS, Math.floor(limit * 0.2)));
      // The last round alone exceeds the tail budget: keep its evidence in the notes and drop the
      // round, so the next call starts under the limit instead of skipping compaction forever.
      if (start < 2) start = messages.length;
      const request = lastIndex(messages, (m) => m.role === "user");
      busy = true;
      try {
        const result = await opts.summarize(messages, `${buildCompactionInstruction()}\n\n${RUN_INSTRUCTION}`);
        if (isTruncatedSummary(result.finishReason) || result.text.trim() === "") throw new Error(`summary unusable (${result.finishReason})`);
        const next: ModelMessage[] = [
          { role: "user", content: `${CHECKPOINT}\n\n${result.text.trim()}` },
          ...(request >= 0 && request < start ? [messages[request]!] : []),
          ...messages.slice(start),
        ];
        log.info(`[compact] run context ~${used} tokens over ${limit}: ${messages.length} messages became ${next.length}`);
        opts.onCompacted?.(next);
        return { messages: next };
      } catch (err) {
        if (opts.abortSignal?.aborted) throw err;
        log.warn(`[compact] run summary failed, continuing: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      } finally {
        busy = false;
      }
    },
  };
}
