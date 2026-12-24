import type { CallTurn } from "../../api/models";
import { LEVEL_RATE } from "./level";

/** Seconds of the recording during which a turn is heard. */
export interface TurnSpan {
  start: number;
  end: number;
}

const WORD_GAP = 0.15;
const SENTENCE_GAP = 0.9;
/** Without audio to look at: what recognising a sentence takes, and how long saying it takes. */
const HEARING_DELAY = 1.2;
const SPEAKING_DELAY = 0.6;
const SECONDS_PER_CHARACTER = 0.065;

function heardSpans(levels: Float32Array | undefined): TurnSpan[] {
  if (!levels?.length) return [];
  const background = [...levels].sort((a, b) => a - b)[Math.floor(levels.length / 5)] ?? 0;
  const threshold = Math.min(0.25, Math.max(0.06, background * 3));
  const spans: TurnSpan[] = [];
  levels.forEach((level, index) => {
    if (level < threshold) return;
    const start = index / LEVEL_RATE;
    const end = start + 1 / LEVEL_RATE;
    const last = spans.at(-1);
    if (last && start - last.end < WORD_GAP) last.end = end;
    else spans.push({ start, end });
  });
  return spans.filter((span) => span.end - span.start > 1.5 / LEVEL_RATE);
}

const length = (spans: TurnSpan[]) => spans.reduce((sum, span) => sum + span.end - span.start, 0);

/** How many of these spans belong to the first of two answers said one after the other. */
function cutAfter(spans: TurnSpan[], expected: number, nextReady: number): number {
  let best = 1;
  let said = 0;
  let distance = Number.POSITIVE_INFINITY;
  spans.forEach((span, index) => {
    said += span.end - span.start;
    const off = Math.abs(said - expected);
    // What is heard before the next answer was ready can only be this one.
    if (span.start < nextReady || off < distance) {
      best = index + 1;
      distance = off;
    }
  });
  return best;
}

/**
 * Finds when each turn is heard. The time saved with a turn is when its text was ready: after the
 * person spoke, and before Kou's voice. The recording says the rest, the person on its first
 * channel and Kou on its second.
 */
export function placeTurns(turns: CallTurn[], startedAt: number, levels: Float32Array[] | null): TurnSpan[] {
  const ready = turns.map((turn) => Math.max(0, (turn.at - startedAt) / 1000));
  const person = heardSpans(levels?.[0]);
  const kou = heardSpans(levels?.[1]);
  const written = turns.reduce((sum, turn) => sum + (turn.role === "assistant" ? turn.text.length : 0), 0);
  const pace = kou.length ? length(kou) / Math.max(1, written) : SECONDS_PER_CHARACTER;
  const spans: TurnSpan[] = [];
  let personEnd = 0;
  let kouEnd = 0;
  turns.forEach((turn, index) => {
    const at = ready[index] ?? 0;
    const estimate = turn.text.length * SECONDS_PER_CHARACTER;
    if (turn.role === "user") {
      const before = person.filter((span) => span.start >= personEnd && span.end <= at + 0.1);
      let first = before.length - 1;
      while (first > 0 && (before[first]?.start ?? 0) - (before[first - 1]?.end ?? 0) < SENTENCE_GAP) first -= 1;
      const end = before.at(-1)?.end ?? Math.max(0, at - HEARING_DELAY);
      spans.push({ start: before[first]?.start ?? Math.max(personEnd, end - estimate), end });
      personEnd = end;
    } else if (turn.role === "assistant") {
      const until = turns.findIndex((other, place) => place > index && other.role === "user");
      const limit = until < 0 ? Number.POSITIVE_INFINITY : (ready[until] ?? 0);
      const mine = kou.filter((span) => span.end > Math.max(kouEnd, at) + 0.05 && span.start < limit);
      const following = turns.findIndex((other, place) => place > index && other.role === "assistant");
      const shared = following > 0 && (until < 0 || following < until);
      const said = shared ? mine.slice(0, cutAfter(mine, turn.text.length * pace, ready[following] ?? 0)) : mine;
      const start = said.length ? Math.max(said[0]?.start ?? 0, kouEnd) : Math.max(kouEnd, at + (kou.length ? 0 : SPEAKING_DELAY));
      const whole = said.at(-1)?.end ?? (kou.length ? start : Math.min(limit, start + estimate));
      // Two answers heard without a pause are told apart by their length.
      const end = shared && said.length === mine.length && said.length > 0 ? Math.min(whole, start + turn.text.length * pace) : whole;
      spans.push({ start, end });
      kouEnd = end;
    } else {
      spans.push({ start: at, end: at });
    }
  });
  return spans;
}
