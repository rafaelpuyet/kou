import type { IncomingMessage, ServerResponse } from "node:http";
import type { SttTestSettings, VoiceTestSettings } from "../../voice/voice-api.js";
import type { PushChannelContext } from "./context.js";
import { json, MAX_UPLOAD, readBody } from "./http.js";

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
    let body: unknown = {};
    try {
      const raw = await readBody(req);
      body = raw.trim() === "" ? {} : JSON.parse(raw);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      json(res, 400, { error: "Expected a JSON object" });
      return true;
    }
    const record = body as { sttModel?: unknown; tts?: unknown };
    if (record.sttModel !== undefined && typeof record.sttModel !== "string") {
      json(res, 400, { error: "sttModel has to be text" });
      return true;
    }
    if (record.tts !== undefined && typeof record.tts !== "boolean") {
      json(res, 400, { error: "tts has to be a boolean" });
      return true;
    }
    try {
      const models = await voice.prepare({
        ...(typeof record.sttModel === "string" ? { sttModel: record.sttModel } : {}),
        ...(typeof record.tts === "boolean" ? { tts: record.tts } : {}),
      });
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
    let body: unknown = {};
    try {
      const raw = await readBody(req);
      body = raw.trim() === "" ? {} : JSON.parse(raw);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      json(res, 400, { error: "Invalid JSON" });
      return true;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      json(res, 400, { error: "Expected a JSON object" });
      return true;
    }
    const record = body as { embedderModel?: unknown; rerankerModel?: unknown; reranker?: unknown };
    if (record.embedderModel !== undefined && typeof record.embedderModel !== "string") {
      json(res, 400, { error: "embedderModel has to be text" });
      return true;
    }
    if (record.rerankerModel !== undefined && typeof record.rerankerModel !== "string") {
      json(res, 400, { error: "rerankerModel has to be text" });
      return true;
    }
    if (record.reranker !== undefined && typeof record.reranker !== "boolean") {
      json(res, 400, { error: "reranker has to be a boolean" });
      return true;
    }
    try {
      const models = await memory.prepare({
        ...(typeof record.embedderModel === "string" ? { embedderModel: record.embedderModel } : {}),
        ...(typeof record.rerankerModel === "string" ? { rerankerModel: record.rerankerModel } : {}),
        ...(typeof record.reranker === "boolean" ? { reranker: record.reranker } : {}),
      });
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
    const record = body as { text?: unknown; settings?: unknown };
    if (typeof record.text !== "string" || record.text.trim() === "") {
      json(res, 400, { error: "text is required" });
      return true;
    }
    if (
      record.settings !== undefined &&
      (typeof record.settings !== "object" || record.settings === null || Array.isArray(record.settings))
    ) {
      json(res, 400, { error: "settings has to be an object" });
      return true;
    }
    try {
      const result = await voice.testSpeak(
        record.text,
        (record.settings ?? {}) as VoiceTestSettings,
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
    const record = body as { audioBase64?: unknown; filename?: unknown; settings?: unknown };
    if (typeof record.audioBase64 !== "string" || record.audioBase64.trim() === "") {
      json(res, 400, { error: "audioBase64 is required" });
      return true;
    }
    if (
      record.settings !== undefined &&
      (typeof record.settings !== "object" || record.settings === null || Array.isArray(record.settings))
    ) {
      json(res, 400, { error: "settings has to be an object" });
      return true;
    }
    const audio = Buffer.from(record.audioBase64, "base64");
    if (audio.byteLength === 0) {
      json(res, 400, { error: "audioBase64 is empty" });
      return true;
    }
    try {
      const result = await voice.testTranscribe(
        new Uint8Array(audio),
        typeof record.filename === "string" ? record.filename : "test.wav",
        (record.settings ?? {}) as SttTestSettings,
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

