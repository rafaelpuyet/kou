import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DictationFocusRequestSchema,
  DictationTranscribeRequestSchema,
  DictationTypeRequestSchema,
} from "@kou/protocol";
import { log } from "../../logger.js";
import type { PushChannelContext } from "./context.js";
import { decodeAudio, json, MAX_UPLOAD, readRequest } from "./http.js";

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
    const body = await readRequest(req, res, DictationTranscribeRequestSchema, undefined, MAX_UPLOAD);
    if (!body) return true;
    const audio = decodeAudio(res, body.audioBase64);
    if (!audio) return true;
    const filename = body.filename?.trim() || "dictation.wav";
    try {
      const result = await transcribe(audio, filename, { preview: body.preview === true });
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
    const body = await readRequest(req, res, DictationFocusRequestSchema);
    if (!body) return true;
    try {
      const focused = await focus(body.window);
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
    const body = await readRequest(req, res, DictationTypeRequestSchema);
    if (!body) return true;
    const { text, continuation, window } = body;
    if (text.trim() === "") {
      json(res, 400, { error: "text is required" });
      return true;
    }
    try {
      const result = await type(text, {
        ...(continuation === true ? { continuation: true } : {}),
        ...(window !== undefined ? { window } : {}),
      });
      json(res, 200, result.ok ? { ok: true, text: result.text } : { ok: false, error: result.error });
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  return false;
}

