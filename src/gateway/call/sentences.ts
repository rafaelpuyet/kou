/**
 * Cuts a text stream into complete sentences without losing characters.
 *
 * An inner dot (1.234,50, kou.com.ar, 3.30) does not end a sentence: it only ends when the
 * terminator is followed by a space or the end. The rest returns as `rest` for the next
 * fragment. It is deliberately conservative: it prefers to wait rather than cut badly.
 */

const TERMINATORS = new Set([".", "!", "?", "…"]);
const ABBREVIATIONS = new Set([
  "sr", "sra", "srta", "dr", "dra", "lic", "ing", "prof", "av", "avda", "nro", "num",
  "pg", "pag", "eg", "etc", "vs", "ud", "uds", "dpto", "tel",
]);

function endsAbbreviation(text: string): boolean {
  const match = /([^\s.]+)\.$/.exec(text.trim());
  return match !== null && ABBREVIATIONS.has((match[1] ?? "").toLowerCase());
}

function safeCut(buffer: string, limit: number): number {
  if (buffer.length <= limit) return buffer.length;
  let cut = buffer.lastIndexOf(" ", limit);
  if (cut < 40) cut = limit;
  // Do not split a surrogate pair (emoji outside the BMP).
  const code = buffer.charCodeAt(cut - 1);
  if (cut > 0 && cut < buffer.length && code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return cut;
}

export function takeSentences(
  buffer: string,
  maxChars = 240,
): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  let start = 0;
  let i = 0;
  while (i < buffer.length) {
    if (!TERMINATORS.has(buffer[i] as string)) {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < buffer.length && TERMINATORS.has(buffer[end] as string)) end += 1;
    // Without a space after, it may be an inner dot: wait for the next fragment.
    if (end === buffer.length) break;
    if (!/\s/.test(buffer[end] as string)) {
      i = end;
      continue;
    }
    const candidate = buffer.slice(start, end).trim();
    if (candidate !== "" && !endsAbbreviation(buffer.slice(start, end))) {
      sentences.push(candidate);
      start = end;
    }
    i = end;
  }

  let rest = buffer.slice(start);
  while (rest.length > maxChars) {
    const cut = safeCut(rest, maxChars);
    const sentence = rest.slice(0, cut).trim();
    if (sentence !== "") sentences.push(sentence);
    rest = rest.slice(cut);
  }
  return { sentences, rest };
}
