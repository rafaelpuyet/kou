// Markdown chunking: by heading sections; oversized ones sub-split by paragraph with one
// paragraph of overlap. Deterministic, no LLM.
import { sha256Hex } from "../../hash.js";

const SECTION_MAX_CHARS = 1300;

interface TextSection {
  heading: string;
  body: string;
}

/** Stable across re-indexes: the hash of the chunk's own location, not a counter. */
export function chunkId(relativePath: string, heading: string, index: number): string {
  return sha256Hex(`${relativePath}\0${heading}\0${index}`).slice(0, 16);
}

/** Split by #{1,4} headings; a section over `maxChars` is sub-split by blank lines (never
 * mid-word) with one paragraph of overlap, so a fact on a boundary is still retrievable. */
export function splitSections(text: string, maxChars = SECTION_MAX_CHARS): TextSection[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const sections: TextSection[] = [];
  const stack: Array<{ level: number; title: string }> = [];
  let current: string[] = [];

  const flush = (): void => {
    const body = current.join("\n").trim();
    if (body.length > 0) {
      const heading = stack.map((s) => s.title).join(" › ");
      sections.push({ heading, body });
    }
    current = [];
  };

  for (const line of lines) {
    const match = /^(#{1,4})\s+(.*)$/.exec(line.trim());
    if (match) {
      flush();
      const level = match[1]!.length;
      const title = match[2]!.trim();
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
      stack.push({ level, title });
      current.push(line);
    } else {
      current.push(line);
    }
  }
  flush();

  const out: TextSection[] = [];
  for (const section of sections) {
    if (section.body.length <= maxChars) {
      out.push(section);
      continue;
    }
    const paragraphs = section.body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    if (paragraphs.length <= 1) {
      out.push(section);
      continue;
    }
    let window: string[] = [];
    let windowLen = 0;
    for (const paragraph of paragraphs) {
      const extra = (window.length > 0 ? 2 : 0) + paragraph.length;
      if (window.length > 0 && windowLen + extra > maxChars) {
        out.push({ heading: section.heading, body: window.join("\n\n") });
        window = [window[window.length - 1]!, paragraph];
        windowLen = window[0]!.length + 2 + paragraph.length;
      } else {
        window.push(paragraph);
        windowLen += extra;
      }
    }
    if (window.length > 0) out.push({ heading: section.heading, body: window.join("\n\n") });
  }
  return out;
}

/** The text actually embedded: path + heading give the address, the body the fact. */
export function chunkText(relativePath: string, section: TextSection): string {
  const prefix = section.heading ? `[${relativePath} › ${section.heading}]` : `[${relativePath}]`;
  return `${prefix}\n${section.body}`;
}
