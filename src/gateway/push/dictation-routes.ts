import type { IncomingMessage, ServerResponse } from "node:http";
import { log } from "../../logger.js";
import type { PushChannelContext } from "./context.js";
import { json, MAX_UPLOAD, readBody } from "./http.js";

export async function handleDictationRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method === "POST" && url.pathname === "/dictation/prepare") {
    const prepare = ctx.opts.dictation?.prepare;
    if (prepare === undefined) {
      json(res, 404, { error: "dictation is not available on this instance" });
      return true;
    }
    try {
      void Promise.resolve(prepare()).catch((err: unknown) =>
        log.warn(
          `[dictation] local STT warm failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      json(res, 200, { ok: true });
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dictation/release") {
    const release = ctx.opts.dictation?.release;
    if (release === undefined) {
      json(res, 404, { error: "dictation is not available on this instance" });
      return true;
    }
    try {
      release();
      json(res, 200, { ok: true });
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dictation/transcribe") {
    const transcribe = ctx.opts.dictation?.transcribe;
    if (transcribe === undefined) {
      json(res, 404, { error: "dictation is not available on this instance" });
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req, MAX_UPLOAD)) || "{}");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      json(res, 400, { error: "Expected a JSON object" });
      return true;
    }
    const record = body as { audioBase64?: unknown; filename?: unknown; preview?: unknown };
    if (typeof record.audioBase64 !== "string" || record.audioBase64.trim() === "") {
      json(res, 400, { error: "audioBase64 is required" });
      return true;
    }
    const audio = Buffer.from(record.audioBase64, "base64");
    if (audio.byteLength === 0) {
      json(res, 400, { error: "audioBase64 is empty" });
      return true;
    }
    const filename =
      typeof record.filename === "string" && record.filename.trim() !== ""
        ? record.filename.trim()
        : "dictation.wav";
    try {
      const result = await transcribe(new Uint8Array(audio), filename, { preview: record.preview === true });
      json(res, 200, result.ok ? { ok: true, text: result.text } : { ok: false, error: result.error });
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dictation/foreground") {
    const foreground = ctx.opts.dictation?.foreground;
    if (foreground === undefined) {
      json(res, 404, { error: "dictation is not available on this instance" });
      return true;
    }
    try {
      const window = foreground();
      json(res, 200, {
        ok: true,
        window: typeof window === "number" && Number.isInteger(window) && window > 0 ? window : null,
      });
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dictation/focus") {
    const focus = ctx.opts.dictation?.focus;
    if (focus === undefined) {
      json(res, 404, { error: "dictation is not available on this instance" });
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      json(res, 400, { error: "Expected a JSON object" });
      return true;
    }
    const record = body as { window?: unknown };
    const window =
      typeof record.window === "number" && Number.isInteger(record.window) && record.window > 0
        ? record.window
        : null;
    if (window === null) {
      json(res, 400, { error: "window must be a positive integer" });
      return true;
    }
    try {
      const focused = await focus(window);
      if (focused) json(res, 200, { ok: true });
      else json(res, 200, { ok: false, error: "could not focus the target window" });
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dictation/type") {
    const type = ctx.opts.dictation?.type;
    if (type === undefined) {
      json(res, 404, { error: "dictation is not available on this instance" });
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      json(res, 400, { error: "Expected a JSON object" });
      return true;
    }
    const record = body as { text?: unknown; continuation?: unknown; window?: unknown };
    if (typeof record.text !== "string" || record.text.trim() === "") {
      json(res, 400, { error: "text is required" });
      return true;
    }
    let window: number | undefined;
    if (record.window !== undefined) {
      if (
        typeof record.window !== "number" ||
        !Number.isInteger(record.window) ||
        record.window <= 0
      ) {
        json(res, 400, { error: "window must be a positive integer" });
        return true;
      }
      window = record.window;
    }
    try {
      const result = await type(record.text, {
        ...(record.continuation === true ? { continuation: true } : {}),
        ...(window !== undefined ? { window } : {}),
      });
      json(res, 200, result.ok ? { ok: true, text: result.text } : { ok: false, error: result.error });
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dictation/insert") {
    const insert = ctx.opts.dictation?.insert;
    if (insert === undefined) {
      json(res, 404, { error: "dictation is not available on this instance" });
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req, MAX_UPLOAD)) || "{}");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      json(res, 400, { error: "Expected a JSON object" });
      return true;
    }
    const record = body as { audioBase64?: unknown; filename?: unknown; continuation?: unknown };
    if (typeof record.audioBase64 !== "string" || record.audioBase64.trim() === "") {
      json(res, 400, { error: "audioBase64 is required" });
      return true;
    }
    const audio = Buffer.from(record.audioBase64, "base64");
    if (audio.byteLength === 0) {
      json(res, 400, { error: "audioBase64 is empty" });
      return true;
    }
    const filename =
      typeof record.filename === "string" && record.filename.trim() !== ""
        ? record.filename.trim()
        : "dictation.wav";
    try {
      const result = await insert(
        new Uint8Array(audio),
        filename,
        record.continuation === true ? { continuation: true } : undefined,
      );
      json(res, 200, result.ok ? { ok: true, text: result.text } : { ok: false, error: result.error });
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  return false;
}

