// Per-run "ask the person" target for `clarify`: the turn's channel lives in the run
// scope (like send_message's SendRef), not in the startup tool context.

const PENDING_DECISION_NOTE =
  "Use the most reasonable assumption only for reversible work within the request. Leave any step that requires the person's decision or consent pending.";

export const NO_PERSON_NOTE =
  `No one is available to answer. ${PENDING_DECISION_NOTE}`;

export const NO_ANSWER_NOTE =
  `The person did not answer within the time limit. ${PENDING_DECISION_NOTE}`;

/** Always offered with the options, so nobody is forced to pick one. Spanish, like the
 * rest of what the person reads. */
export const FREE_TEXT_OPTION = "I will write my answer";

export interface AskQuestion {
  questions?: readonly { question: string; options?: readonly string[] }[];
  question: string;
  /** Suggested answers. Empty = the question takes any text as its answer. */
  options?: readonly string[];
}

export type AskOutcome =
  | { status: "pending"; id: number }
  | { status: "answered"; answer: string }
  | { status: "no-answer"; note: string };

/** Per-run answer target: absent `fn` means there is no person (routine, subagent). */
export interface AskRef {
  fn?: (question: AskQuestion, signal?: AbortSignal) => Promise<AskOutcome>;
  /** True once a question was actually delivered. */
  used?: boolean;
}

export function questionOptions(options: readonly string[] | undefined): string[] {
  const out = (options ?? []).map((o) => o.trim()).filter((o) => o !== "");
  return out.length === 0 ? [] : [...out, FREE_TEXT_OPTION];
}

export function questionText(question: string, options: readonly string[]): string {
  if (options.length === 0) return question;
  return `${question}\n\n${options.map((o, i) => `${i + 1}. ${o}`).join("\n")}`;
}

export type AnswerVerdict =
  | { kind: "option"; answer: string }
  | { kind: "free-text" }
  /** Choice-shaped but no match (out-of-range, malformed list): keep waiting. */
  | { kind: "invalid" }
  /** Not an answer: release the question and treat the message as a new turn. */
  | { kind: "loose" };

/** A bare number, optionally written "2." or "2)". */
const SINGLE_CHOICE_RE = /^(\d+)\s*[.)]?$/;
/** Several choices at once: "1, 2", "1 2", "1;2", "1/2". */
const CHOICE_LIST_RE = /^\d+(\s*[,;/]\s*\d+)+$/;
const CHOICE_LIST_SPACES_RE = /^\d+(\s+\d+)+$/;

/** What one message means: a choice-shaped non-match is `invalid` (keep waiting), any
 * other non-match is `loose` (new turn). */
export function interpretAnswer(
  raw: string,
  options: readonly string[],
  awaitingFreeText: boolean,
): AnswerVerdict {
  const text = raw.trim();
  if (awaitingFreeText) return { kind: "option", answer: text };
  if (options.length === 0) return { kind: "option", answer: text };
  const all = questionOptions(options);
  const freeIndex = all.length - 1;
  const byText = all.findIndex((o) => o.toLowerCase() === text.toLowerCase());
  if (byText >= 0) {
    return byText === freeIndex ? { kind: "free-text" } : { kind: "option", answer: all[byText] as string };
  }
  const single = SINGLE_CHOICE_RE.exec(text);
  if (single !== null) {
    const n = Number(single[1]);
    if (n < 1 || n > all.length) return { kind: "invalid" };
    return n === all.length ? { kind: "free-text" } : { kind: "option", answer: all[n - 1] as string };
  }
  if (CHOICE_LIST_RE.test(text) || CHOICE_LIST_SPACES_RE.test(text)) return { kind: "invalid" };
  return { kind: "loose" };
}

/**
 * One clock for every question of a call: the first arms it and nothing resets it.
 * Non-positive means no limit.
 */
export class AskDeadline {
  private at: number | undefined;

  constructor(private readonly timeoutMs: number) {}

  /** Remaining ms, arming the clock on the first call. */
  remaining(now: number = Date.now()): number {
    if (this.timeoutMs <= 0) return Number.POSITIVE_INFINITY;
    if (this.at === undefined) this.at = now + this.timeoutMs;
    return this.at - now;
  }

  expired(now: number = Date.now()): boolean {
    return this.remaining(now) <= 0;
  }
}
