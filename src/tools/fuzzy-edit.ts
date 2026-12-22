// Tolerant editing: ordered cascade of strategies from strict to loose.
import { detectLineEnding, environmentLineEnding, withLineEnding } from "../text.js";

interface Span {
  start: number;
  end: number;
}

interface EditResult {
  content: string;
  strategy: string;
  /** True for an idempotent no-op (edit already applied): do not rewrite the file. */
  noChange?: boolean;
}

export const IDENTICAL_STRINGS_ERROR =
  "oldText and newText are identical; specify existing text in oldText and replacement in newText.";

// Typographic Unicode -> ASCII (including the Zs family).
const UNICODE_MAP: Record<string, string> = {
  "\u201c": '"',
  "\u201d": '"',
  "\u2018": "'",
  "\u2019": "'",
  "\u2014": "--",
  "\u2013": "-",
  "\u2026": "...",
  "\u00a0": " ",
  "\u2212": "-",
  "\u2000": " ",
  "\u2001": " ",
  "\u2002": " ",
  "\u2003": " ",
  "\u2004": " ",
  "\u2005": " ",
  "\u2006": " ",
  "\u2007": " ",
  "\u2008": " ",
  "\u2009": " ",
  "\u200a": " ",
  "\u202f": " ",
  "\u205f": " ",
  "\u3000": " ",
};

function unicodeNormalize(s: string): string {
  let out = "";
  for (const ch of s) out += UNICODE_MAP[ch] ?? ch;
  return out;
}

/** Whitespace-collapsed form, derived from collapseMap so the two cannot disagree. */
function collapseWs(s: string): string {
  return collapseMap(s).norm;
}

function withoutBoundaries(s: string): string {
  return s.replace(/^[ \t\r]+/, "").replace(/[ \t\r]+$/, "");
}

function findSubstring(haystack: string, needle: string): Span[] {
  const spans: Span[] = [];
  if (needle === "") return spans;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    spans.push({ start: i, end: i + needle.length });
    i = haystack.indexOf(needle, i + needle.length);
  }
  return spans;
}

type Eq = (c: string, p: string, j: number, n: number) => boolean;

/** Original offsets where each line starts (the +1 accounts for the "\n"). */
function lineStarts(lines: string[]): number[] {
  const starts: number[] = [];
  let off = 0;
  for (const line of lines) {
    starts.push(off);
    off += line.length + 1;
  }
  return starts;
}

function spansByLines(content: string, pattern: string, eq: Eq): Span[] {
  const contentLines = content.split("\n");
  let patternLines = pattern.split("\n");
  if (patternLines.length > 1 && patternLines[patternLines.length - 1] === "") patternLines = patternLines.slice(0, -1);
  const n = patternLines.length;
  if (n === 0 || n > contentLines.length) return [];
  const starts = lineStarts(contentLines);
  const spans: Span[] = [];
  for (let i = 0; i + n <= contentLines.length; i++) {
    let ok = true;
    for (let j = 0; j < n; j++) {
      if (!eq(contentLines[i + j] ?? "", patternLines[j] ?? "", j, n)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const start = starts[i] ?? 0;
    const lastLine = i + n - 1;
    const end = (starts[lastLine] ?? 0) + (contentLines[lastLine]?.length ?? 0);
    spans.push({ start, end });
  }
  return spans;
}

function unescapePattern(pattern: string): string {
  return pattern.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\r/g, "\r");
}

function collapseMap(original: string): { norm: string; map: number[] } {
  let norm = "";
  const map: number[] = [];
  let i = 0;
  while (i < original.length) {
    const ch = original[i] as string;
    map.push(i);
    if (ch === " " || ch === "\t") {
      norm += " ";
      while (i < original.length && (original[i] === " " || original[i] === "\t")) i++;
    } else {
      norm += ch;
      i++;
    }
  }
  map.push(original.length);
  return { norm, map };
}

/** Normalized string + a map from normalized index to original index (expansions included). */
function unicodeMap(original: string): { norm: string; map: number[] } {
  let norm = "";
  const map: number[] = [];
  for (let i = 0; i < original.length; i++) {
    const repl = UNICODE_MAP[original[i] as string] ?? (original[i] as string);
    for (let k = 0; k < repl.length; k++) map.push(i);
    norm += repl;
  }
  map.push(original.length);
  return { norm, map };
}

function mapSpans(map: number[], spans: Span[]): Span[] {
  return spans
    .map((s) => ({
      start: map[s.start] ?? 0,
      end: s.end >= map.length ? (map[map.length - 1] ?? 0) : (map[s.end] as number),
    }))
    .filter((s) => s.end >= s.start);
}

function whitespaceNormalizedSpans(content: string, pattern: string): Span[] {
  const np = collapseWs(pattern);
  if (np === "") return [];
  const { norm, map } = collapseMap(content);
  return mapSpans(map, findSubstring(norm, np));
}

function unicodeNormalizedSpans(content: string, pattern: string): Span[] {
  const np = unicodeNormalize(pattern);
  const { norm, map } = unicodeMap(content);
  if (np === "" || (np === pattern && norm === content)) return [];
  return mapSpans(map, findSubstring(norm, np));
}

/**
 * Ratcliff/Obershelp similarity in [0,1], faithful to difflib.SequenceMatcher.ratio so the
 * thresholds below mean the same thing.
 */
function similarityRatio(a: string, b: string): number {
  if (a === b) return 1;
  const total = a.length + b.length;
  if (total === 0) return 1;

  const b2j = new Map<string, number[]>();
  for (let i = 0; i < b.length; i++) {
    const ch = b[i] as string;
    const list = b2j.get(ch);
    if (list === undefined) b2j.set(ch, [i]);
    else list.push(i);
  }
  // difflib autojunk: characters appearing in >1% of a long b are ignored.
  if (b.length >= 200) {
    const ntest = Math.floor(b.length / 100) + 1;
    for (const [ch, list] of b2j) if (list.length > ntest) b2j.delete(ch);
  }

  const longestMatch = (alo: number, ahi: number, blo: number, bhi: number): { i: number; j: number; k: number } => {
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>();
      const js = b2j.get(a[i] as string);
      if (js !== undefined) {
        for (const j of js) {
          if (j < blo) continue;
          if (j >= bhi) break;
          const k = (j2len.get(j - 1) ?? 0) + 1;
          next.set(j, k);
          if (k > bestsize) {
            besti = i - k + 1;
            bestj = j - k + 1;
            bestsize = k;
          }
        }
      }
      j2len = next;
    }
    // No junk class is configured, so only the plain shift-in passes apply.
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti--;
      bestj--;
      bestsize++;
    }
    while (
      besti + bestsize < ahi &&
      bestj + bestsize < bhi &&
      a[besti + bestsize] === b[bestj + bestsize]
    )
      bestsize++;
    return { i: besti, j: bestj, k: bestsize };
  };

  const blocks: Array<{ i: number; j: number; k: number }> = [];
  const queue: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]];
  while (queue.length > 0) {
    const [alo, ahi, blo, bhi] = queue.pop() as [number, number, number, number];
    const m = longestMatch(alo, ahi, blo, bhi);
    if (m.k === 0) continue;
    blocks.push(m);
    if (alo < m.i && blo < m.j) queue.push([alo, m.i, blo, m.j]);
    if (m.i + m.k < ahi && m.j + m.k < bhi) queue.push([m.i + m.k, ahi, m.j + m.k, bhi]);
  }
  blocks.sort((x, y) => x.i - y.i || x.j - y.j || x.k - y.k);

  let matches = 0;
  let i1 = 0;
  let j1 = 0;
  let k1 = 0;
  for (const { i: i2, j: j2, k: k2 } of blocks) {
    if (i1 + k1 === i2 && j1 + k1 === j2) k1 += k2;
    else {
      if (k1 > 0) matches += k1;
      i1 = i2;
      j1 = j2;
      k1 = k2;
    }
  }
  if (k1 > 0) matches += k1;
  return (2 * matches) / total;
}

/** Spans for the accepted ``n``-line windows, offsets from the ORIGINAL lines. */
function lineWindowSpans(contentLines: string[], n: number, indices: number[]): Span[] {
  const starts = lineStarts(contentLines);
  return indices.map((i) => {
    const last = i + n - 1;
    return { start: starts[i] ?? 0, end: (starts[last] ?? 0) + (contentLines[last]?.length ?? 0) };
  });
}

/** Strategy 8: anchor on the first+last lines, score the changed middle. Offsets come from
 * the original lines, so multi-char expansions (em-dash) cannot shift spans. */
function blockAnchorSpans(content: string, pattern: string): Span[] {
  const patternLines = unicodeNormalize(pattern).split("\n");
  if (patternLines.length < 2) return [];
  const firstLine = (patternLines[0] as string).trim();
  const lastLine = (patternLines[patternLines.length - 1] as string).trim();
  const n = patternLines.length;
  const contentLines = content.split("\n");
  const normContentLines = unicodeNormalize(content).split("\n");
  if (n > contentLines.length) return [];

  const potential = new Set<number>();
  for (let i = 0; i + n <= normContentLines.length; i++) {
    if (
      (normContentLines[i] as string).trim() === firstLine &&
      (normContentLines[i + n - 1] as string).trim() === lastLine
    )
      potential.add(i);
  }
  // Looser thresholds (0.10/0.30) matched unrelated blocks; these are the safe floor.
  const threshold = potential.size === 1 ? 0.5 : 0.7;
  const patternMiddle = patternLines.slice(1, -1).join("\n");

  const accepted: number[] = [];
  for (const i of potential) {
    if (n <= 2) accepted.push(i);
    else {
      const contentMiddle = normContentLines.slice(i + 1, i + n - 1).join("\n");
      if (similarityRatio(contentMiddle, patternMiddle) >= threshold) accepted.push(i);
    }
  }
  return lineWindowSpans(contentLines, n, accepted);
}

/** Strategy 9 (last resort): every non-blank line must score >= 0.80. */
function contextAwareSpans(content: string, pattern: string): Span[] {
  const patternLines = pattern.split("\n");
  const contentLines = content.split("\n");
  const n = patternLines.length;
  if (n > contentLines.length) return [];
  const firstPat = (patternLines[0] as string).trim();
  const lastPat = (patternLines[patternLines.length - 1] as string).trim();

  const sim = (a: string, b: string): number => (a === b ? 1 : similarityRatio(a, b));
  const accepted: number[] = [];
  for (let i = 0; i + n <= contentLines.length; i++) {
    const blockLines = contentLines.slice(i, i + n);
    if (sim(firstPat, (blockLines[0] as string).trim()) < 0.8) continue;
    if (sim(lastPat, (blockLines[blockLines.length - 1] as string).trim()) < 0.8) continue;
    const allSimilar = patternLines.every((pLine, j) => {
      const trimmed = pLine.trim();
      return trimmed === "" || sim(trimmed, (blockLines[j] as string).trim()) >= 0.8;
    });
    if (allSimilar) accepted.push(i);
  }
  return lineWindowSpans(contentLines, n, accepted);
}

export function applyFuzzyEdit(content: string, oldText: string, newText: string): EditResult {
  if (oldText === "") throw new Error("oldText is empty; provide the existing text to replace");
  if (oldText.trim() === "") throw new Error("oldText is only whitespace; provide non-blank text");
  if (oldText === newText) throw new Error(IDENTICAL_STRINGS_ERROR);

  // Line endings are the file's: match on LF, then restore the file's dominant ending.
  const eol = detectLineEnding(content, environmentLineEnding());
  const result = applyFuzzyEditLf(
    withLineEnding(content, "\n"),
    withLineEnding(oldText, "\n"),
    withLineEnding(newText, "\n"),
  );
  if (result.noChange === true) return { ...result, content };
  return { ...result, content: withLineEnding(result.content, eol) };
}

function applyFuzzyEditLf(content: string, oldText: string, newText: string): EditResult {
  // 1) exact
  const exact = findSubstring(content, oldText).length;
  if (exact === 1) return { content: content.replace(oldText, () => newText), strategy: "exact" };
  if (exact > 1) throw new Error(`oldText appears ${exact} times (exact match); single match required`);

  // 2) ordered fuzzy cascade, from strict to loose.
  const steps: Array<{ name: string; run: () => Span[] }> = [
    { name: "line_trimmed", run: () => spansByLines(content, oldText, (c, p) => c.trim() === p.trim()) },
    { name: "whitespace_normalized", run: () => whitespaceNormalizedSpans(content, oldText) },
    {
      name: "indentation_flexible",
      run: () => spansByLines(content, oldText, (c, p) => c.replace(/^[ \t]+/, "") === p.replace(/^[ \t]+/, "")),
    },
    {
      name: "escape_normalized",
      run: () => {
        const unescaped = unescapePattern(oldText);
        return unescaped === oldText ? [] : findSubstring(content, unescaped);
      },
    },
    {
      name: "trimmed_boundary",
      run: () =>
        spansByLines(content, oldText, (c, p, j, n) =>
          j === 0 || j === n - 1 ? withoutBoundaries(c) === withoutBoundaries(p) : c === p,
        ),
    },
    { name: "unicode_normalized", run: () => unicodeNormalizedSpans(content, oldText) },
    { name: "block_anchor", run: () => blockAnchorSpans(content, oldText) },
    { name: "context_aware", run: () => contextAwareSpans(content, oldText) },
  ];

  for (const step of steps) {
    const spans = step.run();
    if (spans.length === 0) continue;
    if (spans.length > 1) {
      throw new Error(`oldText matches ${spans.length} regions (${step.name}); single match required`);
    }
    const s = spans[0] as Span;
    return {
      content: content.slice(0, s.start) + newText + content.slice(s.end),
      strategy: step.name,
    };
  }

  // 3) Already applied (only after every strategy missed): idempotent no-op.
  if (newText.trim().length >= 8 && content.includes(newText) && !content.includes(oldText)) {
    return { content, strategy: "already_applied", noChange: true };
  }

  throw new Error("oldText not found (neither exact nor fuzzy)");
}
