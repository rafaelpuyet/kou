import type { TimelineItem } from "../../../store/chat";
import { messageText } from "../../../store/chat";
import { currentItems } from "./timeline";

export const ACCENTS: Record<string, string> = {
  á: "a",
  à: "a",
  ä: "a",
  â: "a",
  ã: "a",
  é: "e",
  è: "e",
  ë: "e",
  ê: "e",
  í: "i",
  ì: "i",
  ï: "i",
  î: "i",
  ó: "o",
  ò: "o",
  ö: "o",
  ô: "o",
  õ: "o",
  ú: "u",
  ù: "u",
  ü: "u",
  û: "u",
  ñ: "n",
  ç: "c",
};

export function normalizeSearch(text: string): string {
  let out = "";
  for (const char of text.toLowerCase()) out += ACCENTS[char] ?? char;
  return out;
}

export function matchesQuery(text: string, query: string): boolean {
  const needle = normalizeSearch(query.trim());
  if (!needle) return true;
  return normalizeSearch(text).includes(needle);
}

export function searchableText(item: TimelineItem): string {
  const base = messageText(item);
  if (item.kind === "user" || item.kind === "assistant") {
    const task = item.kind === "user" && item.todo ? ` ${item.todo.title}` : "";
    return `${base}${task} ${item.attachments.map((attachment) => attachment.name).join(" ")}`;
  }
  if (item.kind === "tool") return `${base} ${item.tool} ${item.detail}`;
  return base;
}

export function searchMatchKeys(items: TimelineItem[], query: string): string[] {
  const needle = normalizeSearch(query.trim());
  if (!needle) return [];
  return currentItems(items)
    .filter((item) => normalizeSearch(searchableText(item)).includes(needle))
    .map((item) => item.key);
}

export function splitHighlight(text: string, query: string): { text: string; hit: boolean }[] {
  const needle = normalizeSearch(query.trim());
  if (!needle) return [{ text, hit: false }];
  const haystack = normalizeSearch(text);
  const segments: { text: string; hit: boolean }[] = [];
  let index = 0;
  while (index < text.length) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) {
      segments.push({ text: text.slice(index), hit: false });
      break;
    }
    if (found > index) segments.push({ text: text.slice(index, found), hit: false });
    segments.push({ text: text.slice(found, found + needle.length), hit: true });
    index = found + needle.length;
  }
  return segments.length > 0 ? segments : [{ text, hit: false }];
}
