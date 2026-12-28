import { redactSecrets } from "../../logger.js";

const DETAILS_CHARS = 20_000;

export const SECRET_FIELD =
  /^(?:password|passphrase|secret|token|(?:api|private)[_-]?key|(?:access|refresh)[_-]?token|authorization|cookie)$/i;
const RECIPIENT_FIELD = /^(?:to|cc|bcc|recipients?)$/i;

/** Only the password: whatever stands before it stays in view, since it may be the real host. Bounded to stay linear. */
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^/\\\s"'?#:@[]{0,300}):(?!\d{0,5}[?#\\])[^/\s"'`;&|$()<>]{0,1000}@/gi;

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
type Limit = (typeof LIMITS)[number] & { keepRecipients: boolean };

/** Addresses stay, because the person decides on where something goes; the masks for logs hide them. */
function safe(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value.replace(URL_PASSWORD, "$1:[REDACTED]@"));
  if (Array.isArray(value)) return value.map(safe);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_FIELD.test(key) ? "[REDACTED]" : safe(item)]));
}

function namesRecipient([key, value]: [string, unknown]): boolean {
  return RECIPIENT_FIELD.test(key) || (value !== null && typeof value === "object" && Object.entries(value).some(namesRecipient));
}

function shorten(value: unknown, limit: Limit, depth = 0): unknown {
  const clip = (text: string): string => (text.length > limit.text ? `${text.slice(0, limit.text)}…` : text);
  if (typeof value === "string") return clip(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= limit.depth && !(limit.keepRecipients && namesRecipient(["", value]))) return clip(JSON.stringify(value));
  let entries: Array<[string, unknown]> = Object.entries(value);
  if (entries.length > limit.entries) {
    const recipients = entries.filter(namesRecipient);
    const others = entries.filter((entry) => !namesRecipient(entry));
    entries = limit.keepRecipients
      ? [...recipients, ...others.slice(0, limit.entries)]
      : [...recipients, ...others].slice(0, limit.entries);
  }
  const kept = entries.map(([key, item]): [string, unknown] =>
    limit.keepRecipients && RECIPIENT_FIELD.test(key) ? [key, item] : [clip(key), shorten(item, limit, depth + 1)]);
  return Array.isArray(value) ? kept.map(([, item]) => item) : Object.fromEntries(kept);
}

export interface ApprovalDetails {
  details?: string;
  detailsShortened?: boolean;
  recipientsShortened?: boolean;
}

/** The arguments as valid JSON that fits. Recipients are cut only when nothing else is left to shorten. */
export function approvalDetails(args: unknown): ApprovalDetails {
  const json = JSON.stringify(args);
  if (json === undefined) return {};
  const value = safe(JSON.parse(json));
  const full = JSON.stringify(value);
  for (const keepRecipients of [true, false]) {
    for (const limit of LIMITS) {
      const details = JSON.stringify(shorten(value, { ...limit, keepRecipients }));
      if (details.length > DETAILS_CHARS) continue;
      return {
        details,
        ...(details !== full ? { detailsShortened: true } : {}),
        ...(keepRecipients ? {} : { recipientsShortened: true }),
      };
    }
  }
  return { detailsShortened: true, recipientsShortened: true };
}
