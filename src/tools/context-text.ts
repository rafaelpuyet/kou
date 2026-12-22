/** Head+tail truncation: the end is where errors and summaries live. */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.4);
  const tail = Math.max(0, maxChars - head);
  const removed = text.length - maxChars;
  return `${text.slice(0, head)}\n\n[...truncated ${removed} chars...]\n\n${text.slice(text.length - tail)}`;
}
