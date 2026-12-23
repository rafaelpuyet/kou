import { z, type ZodType } from "zod";
import type { IncomingMessage, ServerResponse } from "node:http";

export const UPLOAD_ID = /^[a-f0-9]{32}$/;

export const MAX_BODY = 1_000_000;
/** A file can be large; text cannot. */
export const MAX_UPLOAD = 50 * 1024 * 1024;
/** A long voice note fits whole (an hour-long WAV weighs ~115 MB): transcription
 *  splits it into chunks. Other attachments keep the 50 MB cap. */
export const MAX_AUDIO_UPLOAD = 256 * 1024 * 1024;
/** What is typed from the phone fits in a message, not in a document. */
export const MAX_TEXT = 32_000;
export const PAIR_WINDOW_MS = 60_000;
export const MAX_PAIR_ATTEMPTS = 20;

/** What exceeds the limit is rejected with its reason, never cut or lost in a
 * 500. */
export class TooLarge extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function readBytes(
  req: IncomingMessage,
  limit: number,
  excess = `the file exceeds ${Math.round(limit / (1024 * 1024))} MB`,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let overflow = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      // The rest keeps being read and discarded so the phone still receives the 413 response,
      // but a body far beyond the limit is cut instead of draining the process.
      if (size > limit) {
        overflow = true;
        if (size > limit * 4) req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (overflow) reject(new TooLarge(413, excess));
      else resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

export async function readBody(req: IncomingMessage, limit = MAX_BODY): Promise<string> {
  return (await readBytes(req, limit, "the request is too large")).toString("utf-8");
}

export async function readRequest<T>(
  req: IncomingMessage,
  res: ServerResponse,
  schema: ZodType<T>,
  emptyBody?: T,
  limit = MAX_BODY,
): Promise<T | undefined> {
  const raw = await readBody(req, limit);
  let value: unknown;
  try {
    value = raw.trim() === "" && emptyBody !== undefined ? emptyBody : JSON.parse(raw);
  } catch {
    json(res, 400, { error: "Invalid JSON" });
    return undefined;
  }
  return validate(res, schema, value);
}

/** A JSON body whose owner validates it and explains what is wrong; an empty one counts as {}. */
export function readJson(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  return readRequest(req, res, z.unknown(), {});
}

export function validate<T>(res: ServerResponse, schema: ZodType<T>, value: unknown): T | undefined {
  const parsed = schema.safeParse(value);
  if (!parsed.success) json(res, 400, { error: "invalid_request" });
  return parsed.data;
}

/** Runs a handler whose failure is answered with its own reason. */
export async function attempt(
  res: ServerResponse,
  status: number | ((err: unknown) => number),
  run: () => void | Promise<void>,
  extra: Record<string, unknown> = {},
): Promise<true> {
  try {
    await run();
  } catch (err) {
    json(res, typeof status === "number" ? status : status(err), {
      ...extra,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return true;
}

export function unavailable(res: ServerResponse, what?: string): true {
  const subject = what === undefined ? "" : `${what} is `;
  json(res, 404, { error: `${subject}not available on this instance` });
  return true;
}

/** Audio sent inside a JSON body; answers 400 itself when there is none. */
export function decodeAudio(res: ServerResponse, base64: string): Uint8Array | undefined {
  if (base64.trim() === "") {
    json(res, 400, { error: "audioBase64 is required" });
    return undefined;
  }
  const audio = Buffer.from(base64, "base64");
  if (audio.byteLength === 0) {
    json(res, 400, { error: "audioBase64 is empty" });
    return undefined;
  }
  return new Uint8Array(audio);
}

/** The attachment marker of the product's other channels: `MEDIA:/path/to/file`. */
const MEDIA_RE = /\bMEDIA:(\S+)/g;

export function mediaPaths(text: string): string[] {
  return [...text.matchAll(MEDIA_RE)].map((match) => match[1]!);
}

/** Removes the marker from the text: the person reads the message, not the path. */
export function stripMedia(text: string): string {
  return text
    .replace(MEDIA_RE, "")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
}

export function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

export const GOOGLE_UNAVAILABLE = {
  available: false,
  connected: false,
  email: "",
  scopes: [] as string[],
  redirectUri: "",
};

export async function readFormData(req: IncomingMessage, limit: number): Promise<FormData> {
  const contentType = req.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    throw new Error("Expected multipart/form-data");
  }
  const bytes = await readBytes(req, limit);
  return new Response(bytes as unknown as BodyInit, { headers: { "content-type": contentType } }).formData();
}

export function formText(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}

export function formFile(form: FormData, key: string): File | null {
  const value = form.get(key);
  if (typeof value !== "object" || value === null) return null;
  const file = value as Partial<File>;
  return typeof file.arrayBuffer === "function" && typeof file.size === "number" ? (value as File) : null;
}

export function uploadName(raw: string, fallback: string): string {
  return raw.replace(/[^\w.\- ]+/g, "_").slice(-80) || fallback;
}
