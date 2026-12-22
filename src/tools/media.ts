// Tool results that carry media: the tool returns plain JSON with `media` references
// (paths, never bytes), `toModelOutput` turns them into file parts for the model, and
// the transcript stores references that are re-read on replay.
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { ToolResultPart } from "ai";
import type { ModelCapabilities } from "../llm/provider.js";
import { readUserAttachments } from "../session/conversation.js";
import { MAX_IMAGE_BYTES, MAX_MEDIA_BYTES } from "./context.js";
import { sniffImage, unsupportedForVision } from "./image-info.js";
import { assertWithinRoots, pathFrom } from "./paths.js";

type ToolResultOutput = ToolResultPart["output"];

export interface MediaRef {
  path: string;
  mime: string;
}

export type MediaKind = "image" | "audio" | "video" | "document" | "other";
export type MediaModality = Exclude<MediaKind, "other">;

/** Audio containers the OpenAI-compatible providers accept as input_audio parts. */
const AUDIO_INPUT_TYPES = new Set(["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp3"]);

function normalizedMime(mime: string): string {
  return (mime.split(";")[0] ?? "").trim().toLowerCase();
}

export function mediaKind(mime: string): MediaKind {
  const lower = normalizedMime(mime);
  if (lower.startsWith("image/")) return "image";
  if (lower.startsWith("audio/")) return "audio";
  if (lower.startsWith("video/")) return "video";
  if (lower === "application/pdf") return "document";
  return "other";
}

export function isAudioInputSupported(mime: string): boolean {
  return AUDIO_INPUT_TYPES.has(normalizedMime(mime));
}

export function isDocumentInputSupported(mime: string): boolean {
  return normalizedMime(mime) === "application/pdf";
}

/** True when the model accepts a media modality. */
export function supportsModality(
  capabilities: ModelCapabilities | undefined,
  kind: MediaModality,
): boolean {
  if (capabilities === undefined) return false;
  if (kind === "image") return capabilities.vision;
  if (kind === "audio") return capabilities.audio;
  if (kind === "video") return capabilities.video;
  return capabilities.documents === true;
}

export function mediaRefs(output: unknown): MediaRef[] | undefined {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return undefined;
  const raw = (output as { media?: unknown }).media;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const refs: MediaRef[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) return undefined;
    const rec = item as Record<string, unknown>;
    if (typeof rec["path"] !== "string" || typeof rec["mime"] !== "string") return undefined;
    refs.push({ path: rec["path"], mime: rec["mime"] });
  }
  return refs;
}

/** Adds media references to a tool result; only `toModelOutput` turns them into model parts. */
export function withMedia<T extends Record<string, unknown>>(
  output: T,
  refs: readonly MediaRef[],
): T & { media?: MediaRef[] } {
  if (refs.length === 0) return output;
  return { ...output, media: refs.map((ref) => ({ path: ref.path, mime: ref.mime })) };
}

/** Tool output conversion: text/JSON as usual, or content parts with the referenced files. */
export async function mediaModelOutput({ output }: { output: unknown }): Promise<ToolResultOutput> {
  const refs = mediaRefs(output);
  if (refs === undefined) {
    if (typeof output === "string") return { type: "text", value: output };
    return { type: "json", value: JSON.parse(JSON.stringify(output ?? null)) };
  }
  const rest: Record<string, unknown> = { ...(output as Record<string, unknown>) };
  delete rest["media"];
  const value: Array<
    | { type: "text"; text: string }
    | { type: "file"; data: { type: "data"; data: Uint8Array }; mediaType: string; filename: string }
  > = [{ type: "text", text: JSON.stringify(rest) }];
  for (const ref of refs) {
    try {
      const bytes = await readFile(ref.path);
      value.push({
        type: "file",
        data: { type: "data", data: new Uint8Array(bytes) },
        mediaType: ref.mime,
        filename: ref.path,
      });
    } catch {
      value.push({ type: "text", text: `[media file is no longer available: ${ref.path}]` });
    }
  }
  return { type: "content", value };
}

export type UserMediaPart =
  | { type: "image"; image: Uint8Array; mediaType: string }
  | { type: "file"; data: Uint8Array; mediaType: string; filename?: string }
  | { type: "text"; text: string };

function attachmentNote(name: string, mime: string, reason: string): UserMediaPart {
  const label = name.trim() !== "" ? name : "file";
  return { type: "text", text: `[attachment ${label} (${mime}): ${reason}]` };
}

/** Media parts for a user message's attachments when the active model supports each modality. */
export async function userMediaParts(
  dataDir: string,
  text: string,
  capabilities: ModelCapabilities | undefined,
  readableRoots?: readonly string[],
): Promise<UserMediaPart[]> {
  const parsed = readUserAttachments(text);
  if (parsed === undefined) return [];
  const parts: UserMediaPart[] = [];
  for (const item of parsed.attachments) {
    const mime = normalizedMime(item.mime);
    const kind = mediaKind(mime);
    if (kind === "other") continue;
    if (!supportsModality(capabilities, kind)) {
      parts.push(attachmentNote(item.name, mime, `${kind} input is not supported by the active model (${mime})`));
      continue;
    }
    if (kind === "audio" && !isAudioInputSupported(mime)) {
      parts.push(attachmentNote(item.name, mime, `audio input format is not supported (${mime}); use wav or mp3`));
      continue;
    }
    if (kind === "document" && !isDocumentInputSupported(mime)) {
      parts.push(attachmentNote(item.name, mime, `document input format is not supported (${mime}); use PDF`));
      continue;
    }
    let real: string;
    try {
      real = assertWithinRoots(pathFrom(resolve(dataDir), item.path), readableRoots, "readable");
    } catch (err) {
      parts.push(attachmentNote(item.name, mime, err instanceof Error ? err.message : "path is not readable"));
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(real);
    } catch {
      parts.push(attachmentNote(item.name, mime, "file is not available"));
      continue;
    }
    if (kind === "image") {
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        parts.push(attachmentNote(item.name, mime, `image too large: ${bytes.byteLength} bytes`));
        continue;
      }
      const info = sniffImage(bytes);
      if (info.mime === "") {
        parts.push(attachmentNote(item.name, mime, "unsupported image format"));
        continue;
      }
      const unsupported = unsupportedForVision(info);
      if (unsupported !== null) {
        parts.push(attachmentNote(item.name, mime, unsupported));
        continue;
      }
      parts.push({ type: "image", image: new Uint8Array(bytes), mediaType: info.mime });
    } else {
      if (bytes.byteLength > MAX_MEDIA_BYTES) {
        parts.push(attachmentNote(item.name, mime, `${kind} too large: ${bytes.byteLength} bytes`));
        continue;
      }
      parts.push({
        type: "file",
        data: new Uint8Array(bytes),
        mediaType: mime,
        filename: basename(item.path),
      });
    }
  }
  return parts;
}
