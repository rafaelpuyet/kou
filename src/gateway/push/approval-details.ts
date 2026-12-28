import { redact, redactSecrets } from "../../logger.js";

const DETAILS_CHARS = 20_000;

export const SECRET_FIELD =
  /^(?:password|passphrase|secret|token|(?:api|private)[_-]?key|(?:access|refresh)[_-]?token|authorization|cookie)$/i;
const RECIPIENT_FIELD = /^(?:to|cc|bcc|recipients?)$/i;

/** Tried in order until the arguments fit; the last one bounds any input. */
const LIMITS = [
  { text: Infinity, entries: Infinity, depth: Infinity },
  { text: 4_000, entries: Infinity, depth: Infinity },
  { text: 1_000, entries: Infinity, depth: Infinity },
  { text: 300, entries: Infinity, depth: Infinity },
  { text: 300, entries: 100, depth: 6 },
  { text: 100, entries: 50, depth: 4 },
  { text: 20, entries: 20, depth: 1 },
];

/** As strict as `preview`, except that a recipient keeps its address; with `:` or `/` it could be a credential. */
function safe(value: unknown, recipient: boolean): unknown {
  if (typeof value === "string") return recipient && !/[:/]/.test(value) ? redactSecrets(value) : redact(value);
  if (Array.isArray(value)) return value.map((item) => safe(item, recipient));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    SECRET_FIELD.test(key) ? "[REDACTED]" : safe(item, recipient || RECIPIENT_FIELD.test(key)),
  ]));
}

function shorten(value: unknown, limit: (typeof LIMITS)[number], depth = 0): unknown {
  const clip = (text: string): string => (text.length > limit.text ? `${text.slice(0, limit.text)}…` : text);
  if (typeof value === "string") return clip(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= limit.depth) return clip(JSON.stringify(value));
  if (Array.isArray(value)) return value.slice(0, limit.entries).map((item) => shorten(item, limit, depth + 1));
  const entries = Object.entries(value);
  const kept = entries.length > limit.entries
    ? entries.sort(([a], [b]) => Number(RECIPIENT_FIELD.test(b)) - Number(RECIPIENT_FIELD.test(a))).slice(0, limit.entries)
    : entries;
  return Object.fromEntries(kept.map(([key, item]) => [clip(key), shorten(item, limit, depth + 1)]));
}

/** The arguments as valid JSON that fits, always keeping who receives them; says when something was left out. */
export function approvalDetails(args: unknown): { details: string; detailsShortened: boolean } {
  const json = JSON.stringify(args);
  if (json === undefined) return { details: "", detailsShortened: false };
  const value = safe(JSON.parse(json), false);
  const full = JSON.stringify(value);
  for (const limit of LIMITS) {
    const details = JSON.stringify(shorten(value, limit));
    if (details.length <= DETAILS_CHARS) return { details, detailsShortened: details !== full };
  }
  return { details: "", detailsShortened: true };
}
