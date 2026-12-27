// Model media capabilities are tri-state per modality: true, false or unknown (absent).
// Unknown means optimistic attachment: the provider confirms or rejects it on use.
import { basename } from "node:path";
import type { ModelCapabilities } from "./provider-main.js";

export type MediaModality = "image" | "audio" | "video" | "document";
export type CapabilityField = "vision" | "audio" | "video" | "documents";

const FIELDS: Readonly<Record<MediaModality, CapabilityField>> = {
  image: "vision",
  audio: "audio",
  video: "video",
  document: "documents",
};

export function capabilityField(modality: MediaModality): CapabilityField {
  return FIELDS[modality];
}

export function modalityForMime(mime: string): MediaModality | undefined {
  const lower = (mime.split(";")[0] ?? "").trim().toLowerCase();
  if (lower === "image" || lower.startsWith("image/")) return "image";
  if (lower === "audio" || lower.startsWith("audio/")) return "audio";
  if (lower === "video" || lower.startsWith("video/")) return "video";
  if (lower === "application/pdf") return "document";
  return undefined;
}

/** False only when the capability is known unsupported; unknown stays optimistic. */
export function supportsModalityCapability(
  capabilities: ModelCapabilities | undefined,
  modality: MediaModality,
): boolean {
  return capabilities?.[FIELDS[modality]] !== false;
}

function mediaPartModality(part: Record<string, unknown>): MediaModality | undefined {
  const type = part["type"];
  if (type === "file" || type === "media-ref") {
    return typeof part["mediaType"] === "string" ? modalityForMime(part["mediaType"]) : undefined;
  }
  if (type === "image") {
    return typeof part["mediaType"] === "string" ? (modalityForMime(part["mediaType"]) ?? undefined) : "image";
  }
  return undefined;
}

/** Walks model messages or language-model prompts and lists the media modalities they carry. */
export function mediaModalitiesIn(value: unknown): MediaModality[] {
  const found = new Set<MediaModality>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    if (rec["type"] === "tool-result") {
      const output = rec["output"];
      if (output !== null && typeof output === "object") {
        const out = output as Record<string, unknown>;
        if (out["type"] === "content" && Array.isArray(out["value"])) visit(out["value"]);
      }
      return;
    }
    const modality = mediaPartModality(rec);
    if (modality !== undefined) {
      found.add(modality);
      return;
    }
    if (Array.isArray(rec["content"])) visit(rec["content"]);
  };
  visit(value);
  return [...found];
}

export interface RewrittenMedia<T> {
  messages: T[];
  changed: boolean;
}

/** Replaces media content parts matching `shouldReplace` with a text note the model can read. */
export function rewriteMediaParts<T>(
  messages: readonly T[],
  shouldReplace: (modality: MediaModality, part: Record<string, unknown>) => boolean,
  note: (part: Record<string, unknown>, modality: MediaModality) => string = mediaNote,
): RewrittenMedia<T> {
  const rewrite = (node: unknown): { value: unknown; changed: boolean } => {
    if (Array.isArray(node)) {
      let changed = false;
      const out = node.map((item) => {
        const next = rewrite(item);
        if (next.changed) changed = true;
        return next.value;
      });
      return { value: changed ? out : node, changed };
    }
    if (node === null || typeof node !== "object") return { value: node, changed: false };
    const rec = node as Record<string, unknown>;
    if (rec["type"] === "tool-result") {
      const output = rec["output"];
      if (output !== null && typeof output === "object") {
        const out = output as Record<string, unknown>;
        if (out["type"] === "content" && Array.isArray(out["value"])) {
          const next = rewrite(out["value"]);
          if (next.changed) return { value: { ...rec, output: { ...out, value: next.value } }, changed: true };
        }
      }
      return { value: node, changed: false };
    }
    const modality = mediaPartModality(rec);
    if (modality !== undefined && shouldReplace(modality, rec)) {
      return { value: { type: "text", text: note(rec, modality) }, changed: true };
    }
    if (Array.isArray(rec["content"])) {
      const next = rewrite(rec["content"]);
      if (next.changed) return { value: { ...rec, content: next.value }, changed: true };
    }
    return { value: node, changed: false };
  };
  const result = rewrite(messages);
  return { messages: (result.changed ? result.value : messages) as T[], changed: result.changed };
}

export function replaceUnsupportedMedia<T>(messages: readonly T[], modalities: readonly MediaModality[]): RewrittenMedia<T> {
  const set = new Set(modalities);
  return rewriteMediaParts(messages, (modality) => set.has(modality));
}

export function stripUnsupportedMedia<T>(messages: readonly T[], capabilities: ModelCapabilities | undefined): T[] {
  if (capabilities === undefined) return [...messages];
  return rewriteMediaParts(messages, (modality) => !supportsModalityCapability(capabilities, modality)).messages;
}

function mediaNote(part: Record<string, unknown>, modality: MediaModality): string {
  const mediaType = typeof part["mediaType"] === "string" ? part["mediaType"] : modality;
  const raw = typeof part["filename"] === "string" ? part["filename"] : typeof part["path"] === "string" ? part["path"] : "";
  const label = raw === "" ? "file" : basename(raw);
  return `[attachment ${label} (${mediaType}): ${modality} input is not supported by the active model (${mediaType})]`;
}

const NAMED_MODALITIES: ReadonlyArray<readonly [MediaModality, RegExp]> = [
  ["image", /\b(?:images?|vision|image_url|visual)\b/i],
  ["audio", /\b(?:audio|input_audio|speech|voice)\b/i],
  ["video", /\b(?:videos?|video_url)\b/i],
  ["document", /\b(?:documents?|pdfs?|files?)\b/i],
];

const SUPPORT_SIGNALS: readonly RegExp[] = [
  /\bnot\s+support(?:ed|s)?\b/i,
  /\b(?:doesn'?t|does\s+not|don'?t|do\s+not)\s+support\b/i,
  /\bnot\s+(?:accepted|allowed|available|permitted)\b/i,
  /\b(?:cannot|can'?t)\s+(?:accept|process|handle|use|read|take)\b/i,
  /\b(?:doesn'?t|does\s+not)\s+(?:accept|allow|permit|take)\b/i,
  /\bunsupported\b/i,
  /\bunknown\s+variant\b/i,
  /\b(?:invalid|unknown|unsupported)\s+(?:content\s+)?(?:type|variant|part)\b/i,
  /\bonly\s+supports?\s+(?:text|plain\s+text)\b/i,
  /\bsupports?\s+only\s+(?:text|plain\s+text)\b/i,
  /\btext[- ]only\b/i,
  /\bonly\s+supported\s+by\s+(?:certain|some|select|specific|vision)\b/i,
  /\bno\s+(?:available\s+)?(?:endpoints?|models?|providers?|routes?)\b[^.\n]{0,80}\b(?:support|accept|capable)\b/i,
];

const TEXT_ONLY_SIGNAL = /\b(?:only\s+supports?|supports?\s+only)\s+(?:plain\s+)?text\b|\btext[- ]only\b/i;

const INVALID_DATA = new RegExp(
  [
    "\\b(?:invalid|corrupt(?:ed)?|malformed|unreadable|undecodable)\\s+(?:image|audio|video|file|media|pdf)\\b",
    "\\b(?:image|audio|video|file|media|pdf)\\s+(?:data|bytes|format|encoding|contents?)\\s+(?:is|was|are|were)?\\s*(?:invalid|corrupt|malformed|unsupported|not\\s+supported)\\b",
    "\\b(?:unsupported|invalid|unknown)\\s+(?:image|audio|video|file|media|pdf)\\s+(?:format|type|encoding|variant)\\b",
    "\\bfailed\\s+to\\s+(?:decode|process|parse|read|load)\\s+(?:the\\s+)?(?:image|audio|video|file|media|pdf)\\b",
    "\\bdata\\s+is\\s+invalid\\b",
  ].join("|"),
  "i",
);

const NON_MODALITY_FAILURE =
  /\b(?:rate\s*limit|too\s+many\s+requests|quota|overload\w*|capacity|timeout|timed\s+out|deadline|context\s+(?:length|window)|maximum\s+context|payload\s+too\s+large|request\s+too\s+large|unauthori[sz]ed|forbidden|authentication|api\s+key)\b/i;

export function errorStatus(error: unknown): number | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const rec = current as Record<string, unknown>;
    for (const key of ["statusCode", "status", "status_code"]) {
      const value = rec[key];
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
    current = rec["cause"];
  }
  return undefined;
}

export function errorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const collect = (node: unknown, depth: number): void => {
    if (depth > 5 || node === null || node === undefined || seen.has(node)) return;
    if (typeof node === "string") {
      parts.push(node);
      return;
    }
    if (typeof node !== "object") return;
    seen.add(node);
    if (node instanceof Error) parts.push(node.message);
    const rec = node as Record<string, unknown>;
    for (const key of ["message", "responseBody", "detail", "error", "code", "type"]) {
      collect(rec[key], depth + 1);
    }
    if (Array.isArray(rec["errors"])) collect(rec["errors"], depth + 1);
    collect(rec["cause"], depth + 1);
  };
  collect(error, 0);
  return parts.join("\n");
}

/**
 * Modalities that a provider error explicitly calls unsupported among those in the request.
 * Invalid media data, transient failures, auth, rate limits and context limits return undefined.
 */
export function unsupportedModalities(
  error: unknown,
  present: readonly MediaModality[],
): MediaModality[] | undefined {
  const offered = new Set(present);
  if (offered.size === 0) return undefined;
  const status = errorStatus(error);
  if (status !== undefined && (status === 401 || status === 403 || status === 408 || status === 425 || status === 429 || status >= 500)) {
    return undefined;
  }
  const text = errorText(error);
  if (text.trim() === "" || NON_MODALITY_FAILURE.test(text)) return undefined;
  const found = new Set<MediaModality>();
  let general = false;
  for (const clause of text.split(/(?:\r?\n)+|(?<=[.!?])\s+/)) {
    if (clause.trim() === "" || INVALID_DATA.test(clause)) continue;
    if (!SUPPORT_SIGNALS.some((pattern) => pattern.test(clause))) continue;
    const named: MediaModality[] = [];
    for (const [modality, pattern] of NAMED_MODALITIES) {
      if (pattern.test(clause)) named.push(modality);
    }
    for (const modality of named) if (offered.has(modality)) found.add(modality);
    if (named.length === 0 && TEXT_ONLY_SIGNAL.test(clause)) general = true;
  }
  if (found.size > 0) return [...found];
  return general ? [...offered] : undefined;
}
