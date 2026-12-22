/**
 * Normalizes dictated text before typing it into the focused field: newlines and tabs
 * become spaces, control characters are dropped, repeated spaces collapse and the ends
 * are trimmed so a single-line input never submits early.
 */
export function cleanDictationText(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
