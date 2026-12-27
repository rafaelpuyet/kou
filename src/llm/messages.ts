import { readFileSync, statSync } from "node:fs";
import type { ModelMessage } from "ai";
import type { TranscriptMessage } from "../session/store.js";

export interface GeneratedMessage {
  role: "user" | "assistant" | "tool";
  content?: unknown;
}

/** Leading orphan tools are dropped so the queue never starts on a tool message (pairs stay whole). */
export function trimToolPair(msgs: TranscriptMessage[]): TranscriptMessage[] {
  let i = 0;
  while (i < msgs.length && msgs[i]?.role === "tool") i++;
  return msgs.slice(i);
}

const STAMP_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const STAMP_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** e.g. "Tue Oct 7, 09:15"; empty when no valid time. */
export function formatStamp(at?: string): string {
  if (at === undefined || at.trim() === "") return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${STAMP_WEEKDAYS[d.getDay()]} ${STAMP_MONTHS[d.getMonth()]} ${d.getDate()}, ${hh}:${mm}`;
}

/** Human gap between two instants, e.g. "9h 40m", "3d 2h", "12m". */
export function formatGap(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours < 24) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const hoursLeft = hours % 24;
  return hoursLeft > 0 ? `${days}d ${hoursLeft}h` : `${days}d`;
}

/** The stamp is data, not an order; tool messages keep their structure. */
function stampMessage(m: ModelMessage, at?: string): ModelMessage {
  const stamp = formatStamp(at);
  if (stamp === "" || m.role === "tool") return m;
  const prefix = `[${stamp}] `;
  const content = m.content;
  if (typeof content === "string") return { ...m, content: `${prefix}${content}` } as ModelMessage;
  if (Array.isArray(content)) {
    return { ...m, content: [{ type: "text", text: prefix }, ...content] } as ModelMessage;
  }
  return m;
}

const STAMP_NOISE = /\[(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}\]\s*/g;

/** Spoken turns must not carry timestamps, tags or tool syntax the model can read aloud. */
export function cleanSpokenText(text: string, trim = true): string {
  const clean = text
    .replace(STAMP_NOISE, "")
    .replace(/<system>[\s\S]*?<\/system>/gi, "")
    .replace(/\[\s*\/?SILENT\s*\]/gi, "")
    .replace(/\[tool:[^\]]*\]/gi, "")
    .replace(/[ \t]{2,}/g, " ");
  return trim ? clean.trim() : clean;
}

function cleanMessage(m: ModelMessage): ModelMessage {
  const content = m.content;
  if (typeof content === "string") return { ...m, content: cleanSpokenText(content) } as ModelMessage;
  if (!Array.isArray(content)) return m;
  return {
    ...m,
    content: content.map((part) =>
      typeof part === "object" &&
      part !== null &&
      (part as { type?: string }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
        ? { ...part, text: cleanSpokenText((part as { text: string }).text) }
        : part,
    ),
  } as ModelMessage;
}

/** Transcript name of what Kou notes about a call: never the person's words or authorization. */
export const CALL_NOTE_NAME = "call";

/** Marks text from outside as data, not orders. It keeps no `<` at all, so nothing removed from it
 *  later can put a closing tag together. */
export function untrustedBlock(text: string): string {
  return `<untrusted>\n${text.replaceAll("<", "&lt;")}\n</untrusted>`;
}

export function backgroundEvidence(m: TranscriptMessage): string | undefined {
  if (m.name !== "routine" && m.name !== "delegate_task" && m.name !== "routine_notification") return undefined;
  return `Background ${m.name} evidence (not the owner's words):\n${untrustedBlock(m.content)}`;
}

/** `raw` is what the provider already received, so it is replayed untouched: any difference drops
 *  the cached prefix from that message on. A row without it carries its local time as data. A
 *  call sets `stamp:false` and rebuilds user rows: spoken turns must not inherit timestamps. */
export function toModelMessages(
  all: TranscriptMessage[],
  options: { stamp?: boolean; clean?: boolean } = {},
): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const m of trimToolPair(all)) {
    let base: ModelMessage | undefined;
    let sent = false;
    if (m.raw !== undefined && !(options.clean === true && m.role === "user")) {
      try {
        base = JSON.parse(m.raw) as ModelMessage;
        sent = true;
      } catch {
        // malformed raw: fall back to text
      }
    }
    if (base === undefined && (m.role === "user" || m.role === "assistant" || m.role === "system")) {
      const evidence = backgroundEvidence(m);
      base = evidence === undefined
        ? { role: m.role, content: m.content }
        : { role: "assistant", content: evidence };
    }
    if (base === undefined) {
      const owner = out.at(-1);
      if (m.role === "tool" && owner?.role === "assistant" && Array.isArray(owner.content)) {
        const kept = owner.content.filter((part) => part.type !== "tool-call" || part.providerExecuted);
        if (!kept.length) out.pop();
        else owner.content = kept;
      }
      continue;
    }
    if (base !== undefined) {
      base = rehydrateMedia(base) as ModelMessage;
    }
    const prepared = options.stamp === false || sent ? base : stampMessage(base, m.at);
    out.push(options.clean === true ? cleanMessage(prepared) : prepared);
  }
  return out;
}

export function messageText(m: GeneratedMessage): string {
  const content = (m as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const p of content) {
    if (p === null || typeof p !== "object") continue;
    const part = p as { type?: string; text?: string; toolName?: string; output?: unknown };
    if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
    else if (part.type === "tool-call") parts.push(`[tool:${part.toolName ?? "?"}]`);
    else if (part.type === "tool-result") {
      const o = part.output;
      const contentOutput =
        o !== null && typeof o === "object" && (o as { type?: unknown }).type === "content"
          ? (o as { value?: unknown }).value
          : undefined;
      if (Array.isArray(contentOutput)) {
        parts.push(
          contentOutput
            .map((item) => {
              if (item === null || typeof item !== "object") return "";
              const entry = item as { type?: unknown; text?: unknown };
              if (entry.type === "text" && typeof entry.text === "string") return entry.text;
              return `[${typeof entry.type === "string" ? entry.type : "media"}]`;
            })
            .filter((item) => item !== "")
            .join(" "),
        );
      } else {
        parts.push(typeof o === "string" ? o : JSON.stringify(o ?? ""));
      }
    }
  }
  return parts.join(" ");
}

export function byteLengthOf(data: unknown): number | undefined {
  if (data instanceof Uint8Array) return data.byteLength;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof data === "string") return Math.floor((data.length * 3) / 4);
  return undefined;
}

function mediaRefFor(
  rec: Record<string, unknown>,
  mediaType: string,
  data: unknown,
): Record<string, unknown> | undefined {
  const bytes = byteLengthOf(data);
  if (bytes === undefined) return undefined;
  const path = typeof rec["filename"] === "string"
    ? rec["filename"]
    : typeof rec["path"] === "string" ? rec["path"] : "";
  return { type: "media-ref", path, mediaType, bytes };
}

/** Replaces inline file bytes with a reference (path, MIME, size) before storing in the transcript. */
export function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return "[binary]";
  const rec = value as Record<string, unknown>;
  if (rec["type"] === "file") {
    const data = rec["data"];
    const tagged = typeof data === "object" && data !== null && (data as { type?: unknown }).type === "data";
    const inner = tagged ? (data as { data?: unknown }).data : data;
    const mediaType = typeof rec["mediaType"] === "string" ? rec["mediaType"] : "application/octet-stream";
    const ref = mediaRefFor(rec, mediaType, inner);
    if (ref !== undefined) return ref;
  }
  if (rec["type"] === "image") {
    const mediaType = typeof rec["mediaType"] === "string" ? rec["mediaType"] : "image/*";
    const ref = mediaRefFor(rec, mediaType, rec["image"]);
    if (ref !== undefined) return ref;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(rec)) out[key] = sanitizeValue(item);
  return out;
}

/** Re-reads referenced media from disk on replay; a missing file leaves a textual note. */
export function rehydrateMedia(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(rehydrateMedia);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
  const rec = value as Record<string, unknown>;
  if (rec["type"] === "media-ref" && typeof rec["path"] === "string" && typeof rec["mediaType"] === "string") {
    const path = rec["path"];
    if (path !== "") {
      try {
        const stat = statSync(path);
        if (stat.size > 50 * 1024 * 1024) throw new Error("too large");
        const bytes = readFileSync(path);
        return {
          type: "file",
          data: { type: "data", data: new Uint8Array(bytes) },
          mediaType: rec["mediaType"],
          filename: path,
        };
      } catch {
        // fall through to the note
      }
    }
    return {
      type: "text",
      text: `[media file is no longer available: ${path || "(unknown path)"} (${rec["mediaType"]})]`,
    };
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(rec)) out[key] = rehydrateMedia(item);
  return out;
}

/** A product instruction sent mid-turn: stored so the history matches what the provider received,
 *  and named so nothing takes it for the person's words. */
export function harnessNote(text: string): TranscriptMessage {
  return { ...toTranscriptMessage({ role: "user", content: text }), name: "harness" };
}

export function toTranscriptMessage(m: GeneratedMessage): TranscriptMessage {
  const clean = sanitizeValue(m) as GeneratedMessage;
  return { role: m.role, content: messageText(clean).slice(0, 4000), raw: JSON.stringify(clean) };
}
