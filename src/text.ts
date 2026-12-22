// Small text helpers shared across surfaces: whitespace collapse, the two
// truncation directions (keep the head, keep the tail), and line endings. One
// implementation so previews, highlights, and file writes never drift apart.
import { EOL } from "node:os";

const ANSI_RE =
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

/** The newline style a text file uses. */
export type LineEnding = "\n" | "\r\n";

/** The line ending of the environment running the product, for a file that has
 * none of its own to respect. */
export function environmentLineEnding(): LineEnding {
  return EOL === "\r\n" ? "\r\n" : "\n";
}

/** The line ending `text` already uses. CRLF and bare LF are counted; a tie,
 * or no newline at all, falls back to `fallback`. */
export function detectLineEnding(text: string, fallback: LineEnding): LineEnding {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  if (crlf > lf) return "\r\n";
  if (lf > crlf) return "\n";
  return fallback;
}

/** Rewrites the CRLF/LF newlines in `text` to `eol`, leaving lone `\r`
 * untouched. Idempotent, so it is safe to apply to already-normalized text. */
export function withLineEnding(text: string, eol: LineEnding): string {
  const lf = text.replace(/\r\n/g, "\n");
  return eol === "\n" ? lf : lf.replace(/\n/g, "\r\n");
}

/** Collapse every whitespace run (newlines included) to a single space and trim. */
export function oneLine(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** Tail-truncate to `max` chars with an ellipsis (keeps the beginning). */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}\u2026`;
}

/** Tail-truncate to `max` chars (ellipsis included) on a word boundary: when
 * the cut falls inside a word it backs up to the previous space, so the result
 * never ends mid-word. Used by progress previews, where 60/100 are product
 * limits. */
export function clipWords(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max === 1) return "\u2026";
  const limit = max - 1;
  let cut = limit;
  if (cut < text.length && text[cut] !== " " && text[cut - 1] !== " ") {
    const space = text.lastIndexOf(" ", cut - 1);
    if (space > 0) cut = space;
  }
  return `${text.slice(0, cut).trimEnd()}\u2026`;
}

/** Head-truncate to `max` chars with the truncation marker (keeps the end of
 * the input out; the beginning is what the caller wants to keep). */
