import type { IncomingMessage, ServerResponse } from "node:http";
import {
  MemoryPrepareRequestSchema,
  VoicePrepareRequestSchema,
  VoiceTestRequestSchema,
  VoiceTestTranscribeRequestSchema,
} from "@kou/protocol";
import type { SttTestSettings, VoiceTestSettings } from "../../voice/voice-api.js";
import type { PushChannelContext } from "./context.js";
import { attempt, decodeAudio, json, MAX_UPLOAD, readRequest, unavailable } from "./http.js";

export async function handleVoiceRoutes(
  ctx: PushChannelContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const voice = ctx.opts.voice;
  if (method === "POST" && url.pathname === "/voice/prepare") {
    if (voice?.prepare === undefined) return unavailable(res, "voice preparation");
    const { prepare } = voice;
    const body = await readRequest(req, res, VoicePrepareRequestSchema, {});
    if (!body) return true;
    return attempt(res, 400, async () => json(res, 200, { ok: true, models: await prepare(body) }));
  }
  if (method === "POST" && url.pathname === "/memory/prepare") {
    const prepare = ctx.opts.memory?.prepare;
    if (prepare === undefined) return unavailable(res, "memory preparation");
    const body = await readRequest(req, res, MemoryPrepareRequestSchema, {});
    if (!body) return true;
    return attempt(res, 400, async () => json(res, 200, { ok: true, models: await prepare(body) }));
  }
  if (method === "POST" && url.pathname === "/voice/test") {
    if (voice?.testSpeak === undefined) return unavailable(res, "voice test");
    const { testSpeak } = voice;
    const body = await readRequest(req, res, VoiceTestRequestSchema);
    if (!body) return true;
    if (body.text.trim() === "") {
      json(res, 400, { error: "text is required" });
      return true;
    }
    return attempt(res, 500, async () => {
      const result = await testSpeak(body.text, (body.settings ?? {}) as VoiceTestSettings);
      if (!result.ok) {
        json(res, 422, { ok: false, error: result.error });
        return;
      }
      res.writeHead(200, {
        "content-type": result.format === "mp3" ? "audio/mpeg" : "audio/wav",
        "content-length": String(result.audio.byteLength),
        "cache-control": "no-store",
      });
      res.end(Buffer.from(result.audio));
    }, { ok: false });
  }
  if (method === "POST" && url.pathname === "/voice/test/transcribe") {
    if (voice?.testTranscribe === undefined) return unavailable(res, "transcription test");
    const { testTranscribe } = voice;
    const body = await readRequest(req, res, VoiceTestTranscribeRequestSchema, undefined, MAX_UPLOAD);
    if (!body) return true;
    const audio = decodeAudio(res, body.audioBase64);
    if (!audio) return true;
    return attempt(res, 500, async () => {
      const settings = (body.settings ?? {}) as SttTestSettings;
      json(res, 200, await testTranscribe(audio, body.filename ?? "test.wav", settings));
    }, { ok: false });
  }
  return false;
}
