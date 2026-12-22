// A cut tool call means the request was too tight: repeat it with a bigger budget. Cut prose is
// appended and the model asked to continue. Both stop after four attempts; open prose is delivered marked.
import type { ModelMessage } from "ai";

export const MAX_TRUNCATION_ATTEMPTS = 4;

export const TRUNCATION_OUTPUT_TOKENS_BASE = 8_192;

export const TRUNCATED_MARKER = "[response truncated: output token limit]";

export const CONTINUE_AFTER_TRUNCATION =
  "Your previous response was cut off by the output token limit. Continue exactly from where you stopped, " +
  "without repeating what you already wrote and without restarting the answer.";

/** Doubles what the provider reported so the retry is always larger than the cut attempt; the base is the floor when usage is unknown. */
export function nextTruncationBudget(previousOutputTokens?: number): number {
  const observed =
    typeof previousOutputTokens === "number" && Number.isFinite(previousOutputTokens) && previousOutputTokens > 0
      ? Math.ceil(previousOutputTokens)
      : 0;
  return Math.max(TRUNCATION_OUTPUT_TOKENS_BASE, observed * 2);
}

/** The provider withheld the answer: not truncation, not delivered — the backup model takes over. */
export function isContentFilter(finishReason: string): boolean {
  return finishReason === "content-filter";
}

export class ContentFilterError extends Error {
  constructor() {
    super("llm response withheld by the provider content filter");
    this.name = "ContentFilterError";
  }
}

export interface TruncationAttempt {
  text: string;
  used: string[];
  generated: ModelMessage[];
  finishReason: string;
  toolActivity: boolean;
  outputTokens?: number;
}

interface TruncationOutcome {
  text: string;
  used: string[];
  generated: ModelMessage[];
  /** True when the prose never closed inside the attempt cap. */
  truncated: boolean;
}

function marked(text: string): string {
  return text.trim() === "" ? text : `${text}\n\n${TRUNCATED_MARKER}`;
}

export async function resolveTruncation(opts: {
  first: TruncationAttempt;
  shouldStop?: () => boolean;
  retryToolCall: (maxOutputTokens: number) => Promise<TruncationAttempt>;
  continueText: (textSoFar: string) => Promise<TruncationAttempt>;
}): Promise<TruncationOutcome> {
  let last = opts.first;
  let text = last.text;
  const used = new Set(last.used);
  const generated = [...last.generated];
  for (let i = 0; last.finishReason === "length" && i < MAX_TRUNCATION_ATTEMPTS && !opts.shouldStop?.(); i++) {
    const retryTool = last.toolActivity;
    last = retryTool
      ? await opts.retryToolCall(nextTruncationBudget(last.outputTokens))
      : await opts.continueText(text);
    for (const name of last.used) used.add(name);
    generated.push(...last.generated);
    text = retryTool ? last.text : text + last.text;
  }
  const truncated = last.finishReason === "length";
  return { text: truncated ? marked(text) : text, used: [...used], generated, truncated };
}
