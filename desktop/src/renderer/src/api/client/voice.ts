import { bytesToBase64 } from "./codecs";
import type { SttTestDraftPatch, SttTestResponse, VoiceTestDraftPatch, VoiceTestResponse } from "./codecs";
import { KouApiSettings } from "./settings";
import { parseMemoryModelsStatus, parseVoiceModelsStatus } from "../models";
import type { MemoryModelsStatus, VoiceModelsStatus } from "../models";

export class KouApiVoice extends KouApiSettings {
  async voicePrepare(options: { sttModel?: string; tts?: boolean } = {}): Promise<VoiceModelsStatus> {
    const payload: Record<string, unknown> = {};
    if (options.sttModel !== undefined && options.sttModel.trim() !== "") {
      payload.sttModel = options.sttModel.trim();
    }
    if (options.tts !== undefined) payload.tts = options.tts;
    const response = await this.request("POST", "/voice/prepare", { json: payload });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { models?: unknown };
    return parseVoiceModelsStatus(body.models);
  }

  async memoryPrepare(
    options: { embedderModel?: string; rerankerModel?: string; reranker?: boolean } = {},
  ): Promise<MemoryModelsStatus> {
    const payload: Record<string, unknown> = {};
    if (options.embedderModel !== undefined && options.embedderModel.trim() !== "") {
      payload.embedderModel = options.embedderModel.trim();
    }
    if (options.rerankerModel !== undefined && options.rerankerModel.trim() !== "") {
      payload.rerankerModel = options.rerankerModel.trim();
    }
    if (options.reranker !== undefined) payload.reranker = options.reranker;
    const response = await this.request("POST", "/memory/prepare", { json: payload });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { models?: unknown };
    return parseMemoryModelsStatus(body.models);
  }

  async voiceTest(text: string, settings: VoiceTestDraftPatch): Promise<VoiceTestResponse> {
    const response = await this.request("POST", "/voice/test", {
      json: { text, settings },
      timeoutMs: 180_000,
    });
    if (response.ok) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      const type = (response.headers.get("content-type") ?? "").toLowerCase();
      return { ok: true, audio: bytes, format: type.includes("wav") ? "wav" : "mp3" };
    }
    let message = `error ${response.status}`;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string" && body.error.trim() !== "") message = body.error;
    } catch {
      // Keep the status text.
    }
    if (response.status === 401) this.trip();
    return { ok: false, error: message };
  }

  async voiceTestTranscribe(
    audio: Uint8Array,
    filename: string,
    settings: SttTestDraftPatch,
  ): Promise<SttTestResponse> {
    const response = await this.request("POST", "/voice/test/transcribe", {
      json: { audioBase64: bytesToBase64(audio), filename, settings },
      timeoutMs: 180_000,
    });
    if (response.status === 401) {
      await this.fail(response);
    }
    if (!response.ok) {
      let message = `error ${response.status}`;
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body.error === "string" && body.error.trim() !== "") message = body.error;
      } catch {
        // Keep the status text.
      }
      return { ok: false, error: message };
    }
    const body = (await response.json()) as {
      ok?: unknown;
      text?: unknown;
      provider?: unknown;
      error?: unknown;
    };
    if (body.ok === true) {
      return {
        ok: true,
        text: typeof body.text === "string" ? body.text : "",
        ...(typeof body.provider === "string" && body.provider !== ""
          ? { provider: body.provider }
          : {}),
      };
    }
    return {
      ok: false,
      error: typeof body.error === "string" && body.error.trim() !== "" ? body.error : "error",
    };
  }
}
