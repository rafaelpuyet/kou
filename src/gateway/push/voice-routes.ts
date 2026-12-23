import type { IncomingMessage, ServerResponse } from "node:http";
import {
  MemoryPrepareRequestSchema,
  VoicePrepareRequestSchema,
  VoiceTestRequestSchema,
  VoiceTestTranscribeRequestSchema,
} from "@kou/protocol";
import type { SttTestSettings, VoiceTestSettings } from "../../voice/voice-api.js";
import type { PushChannelContext } from "./context.js";
import { decodeAudio, json, MAX_UPLOAD, readRequest } from "./http.js";

export async function handleVoiceRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  // What the app can see of the server and what it can change without restarting it. It is a
  // a separate read of `/config` because it grows: voice and transcription still only
  // read, and changing them is the next stage.
  if (method === "POST" && url.pathname === "/voice/prepare") {
    const voice = ctx.opts.voice;
    if (voice?.prepare === undefined) {
      json(res, 404, { error: "voice preparation is not available on this instance" });
      return true;
    }
    const body = await readRequest(req, res, VoicePrepareRequestSchema, {});
    if (!body) return true;
    try {
      const models = await voice.prepare(body);
      json(res, 200, { ok: true, models });
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/memory/prepare") {
    const memory = ctx.opts.memory;
    if (memory?.prepare === undefined) {
      json(res, 404, { error: "memory preparation is not available on this instance" });
      return true;
    }
    const body = await readRequest(req, res, MemoryPrepareRequestSchema, {});
    if (!body) return true;
    try {
      const models = await memory.prepare(body);
      json(res, 200, { ok: true, models });
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/voice/test") {
    const voice = ctx.opts.voice;
    if (voice?.testSpeak === undefined) {
      json(res, 404, { error: "voice test is not available on this instance" });
      return true;
    }
    const body = await readRequest(req, res, VoiceTestRequestSchema);
    if (!body) return true;
    if (body.text.trim() === "") {
      json(res, 400, { error: "text is required" });
      return true;
    }
    try {
      const result = await voice.testSpeak(
        body.text,
        (body.settings ?? {}) as VoiceTestSettings,
      );
      if (!result.ok) {
        json(res, 422, { ok: false, error: result.error });
        return true;
      }
      const contentType = result.format === "mp3" ? "audio/mpeg" : "audio/wav";
      res.writeHead(200, {
        "content-type": contentType,
        "content-length": String(result.audio.byteLength),
        "cache-control": "no-store",
      });
      res.end(Buffer.from(result.audio));
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  if (method === "POST" && url.pathname === "/voice/test/transcribe") {
    const voice = ctx.opts.voice;
    if (voice?.testTranscribe === undefined) {
      json(res, 404, { error: "transcription test is not available on this instance" });
      return true;
    }
    const body = await readRequest(req, res, VoiceTestTranscribeRequestSchema, undefined, MAX_UPLOAD);
    if (!body) return true;
    const audio = decodeAudio(res, body.audioBase64);
    if (!audio) return true;
    try {
      const result = await voice.testTranscribe(
        audio,
        body.filename ?? "test.wav",
        (body.settings ?? {}) as SttTestSettings,
      );
      if (result.ok) {
        json(res, 200, {
          ok: true,
          text: result.text,
          ...(result.provider !== undefined ? { provider: result.provider } : {}),
        });
      } else {
        json(res, 200, { ok: false, error: result.error });
      }
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  return false;
}

