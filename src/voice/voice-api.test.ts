// Handlers behind /voice/test, /voice/test/transcribe and /voice/prepare: draft overrides
// merge over saved settings without leaking keys, and test buttons run only the selected provider.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createVoiceHandlers, mergeSttTestSettings, mergeVoiceTestSettings } from "./voice-api.js";
import { defaultVoiceSettings } from "./speak.js";
import type { VoiceSettings } from "./speak.js";
import type { TranscribeOpts } from "./transcribe.js";
import type { VoiceModelsStatus } from "./provisioning.js";
import { withDir } from "../testing/toolkit.js";

const MODELS: VoiceModelsStatus = {
  stt: { state: "downloading", progress: 0.2, model: "cohere-transcribe-2.0-nano" },
  tts: { state: "idle", progress: null, model: "phonon" },
};

function baseVoice(): VoiceSettings {
  return defaultVoiceSettings({
    provider: "phonon",
    voice: "Zoey",
    language: "en",
    speed: 1.0,
    openai: { baseUrl: "https://saved.example.test/v1", apiKey: "saved-key", model: "tts-1", voice: "alloy", format: "mp3" },
  });
}

describe("voice test settings merging", () => {
  it("overrides draft voice settings, keeps the saved remote key when omitted and clamps speed", () => {
    const merged = mergeVoiceTestSettings(baseVoice(), {
      provider: "openai",
      voice: "Micah",
      language: "es",
      speed: 1.8,
      openai: { baseUrl: "https://draft.example.test", model: "gpt-4o-mini-tts", voice: "nova", format: "wav" },
    });
    assert.deepEqual(
      [merged.provider, merged.voice, merged.language, merged.speed, merged.openai],
      ["openai", "Micah", "es", 1.8, {
        baseUrl: "https://draft.example.test",
        apiKey: "saved-key",
        model: "gpt-4o-mini-tts",
        voice: "nova",
        format: "wav",
      }],
    );
    const cleared = mergeVoiceTestSettings(baseVoice(), { speed: 99, openai: { apiKey: "" } });
    assert.deepEqual([cleared.speed, cleared.openai?.apiKey, cleared.provider], [3, "", "phonon"]);
  });

  it("overrides STT settings, keeps or clears the saved key explicitly and ignores invalid providers", () => {
    const base = {
      provider: "auto" as const,
      language: "es",
      model: "whisper-1",
      baseUrl: "https://old.example.test/v1",
      apiKey: "saved-stt-key",
    };
    const kept = mergeSttTestSettings(base, { provider: "openai", baseUrl: "https://new.example.test/v1", model: "whisper-1" });
    assert.deepEqual(kept, {
      provider: "openai",
      language: "es",
      model: "whisper-1",
      baseUrl: "https://new.example.test/v1",
      apiKey: "saved-stt-key",
    });
    assert.equal(mergeSttTestSettings(base, { apiKey: "" }).apiKey, "");
    assert.equal(mergeSttTestSettings(base, { provider: "bogus" }).provider, "auto");
  });
});

describe("voice endpoint handlers", () => {
  it("runs the TTS test with merged draft settings and returns concrete errors", () =>
    withDir("kou-voice-api-", async (dir) => {
      const captured: Array<{ text: string; settings: VoiceSettings; dir: string }> = [];
      const handlers = createVoiceHandlers({
        dataDir: dir,
        voiceSettings: baseVoice,
        sttSettings: () => ({}),
        models: () => MODELS,
        runSpeak: async (text, settings, dataDir) => {
          captured.push({ text, settings, dir: dataDir });
          return text === "hello"
            ? { ok: true, audio: new Uint8Array([1, 2, 3]), format: "mp3" }
            : { ok: false, error: "OpenAI-compatible TTS HTTP 401: bad key" };
        },
      });
      const result = await handlers.testSpeak("  hello  ", {
        provider: "openai",
        openai: { baseUrl: "https://draft.example.test/v1", model: "tts-1", voice: "nova" },
      });
      assert.deepEqual(result, { ok: true, audio: new Uint8Array([1, 2, 3]), format: "mp3" });
      assert.deepEqual([captured[0]?.text, captured[0]?.dir], ["hello", dir]);
      assert.deepEqual(
        [captured[0]?.settings.provider, captured[0]?.settings.openai?.apiKey, captured[0]?.settings.openai?.voice],
        ["openai", "saved-key", "nova"],
      );
      assert.deepEqual(await handlers.testSpeak("hola", {}), { ok: false, error: "OpenAI-compatible TTS HTTP 401: bad key" });
      assert.equal((await handlers.testSpeak("   ", {})).ok, false);
    }));

  it("runs the STT test only with the selected provider and merges saved keys", async () => {
    const captured: TranscribeOpts[] = [];
    const handlers = createVoiceHandlers({
      dataDir: "data",
      voiceSettings: baseVoice,
      sttSettings: () => ({ provider: "auto", language: "es", model: "whisper-1", apiKey: "saved-stt-key" }),
      models: () => MODELS,
      runTranscribe: async (_audio, opts) => {
        if (opts !== undefined) captured.push(opts);
        return captured.length === 1
          ? { ok: true, text: "hola", provider: "openai" }
          : { ok: false, reason: "provider-failed", message: "OpenAI-compatible STT HTTP 500: boom" };
      },
    });
    const result = await handlers.testTranscribe(new Uint8Array([1, 2]), "sample.wav", {
      provider: "openai",
      baseUrl: "https://api.example.test/v1",
      model: "whisper-1",
    });
    assert.deepEqual(result, { ok: true, text: "hola", provider: "openai" });
    assert.deepEqual(
      [captured[0]?.provider, captured[0]?.baseUrl, captured[0]?.model, captured[0]?.apiKey, captured[0]?.language, captured[0]?.filename, captured[0]?.fallback],
      ["openai", "https://api.example.test/v1", "whisper-1", "saved-stt-key", "es", "sample.wav", false],
      "the test button must not hide a provider failure behind fallback",
    );
    const empty = await handlers.testTranscribe(new Uint8Array(0), "a.wav", {});
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.match(empty.error, /empty audio/);
    assert.deepEqual(await handlers.testTranscribe(new Uint8Array([1]), "a.wav", {}), {
      ok: false,
      error: "OpenAI-compatible STT HTTP 500: boom",
    });
  });

  it("forwards prepare requests to the provisioner", async () => {
    const calls: Array<{ sttModel?: string; tts?: boolean }> = [];
    const handlers = createVoiceHandlers({
      dataDir: "data",
      voiceSettings: baseVoice,
      sttSettings: () => ({}),
      models: () => MODELS,
      prepare: (opts) => {
        calls.push(opts);
        return MODELS;
      },
    });
    assert.deepEqual(await handlers.prepare({ sttModel: "cohere-transcribe-2.0", tts: true }), MODELS);
    assert.deepEqual(calls, [{ sttModel: "cohere-transcribe-2.0", tts: true }]);
  });
});
