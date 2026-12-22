import { describe, expect, it } from "vitest";
import type { ServerSettings } from "../../src/renderer/src/api/models";
import { parseServerSettings } from "../../src/renderer/src/api/models";
import {
  compactionTrigger,
  formatTokens,
  parseContextOverride,
} from "../../src/renderer/src/components/screens/tuning";
import {
  DEFAULT_STT_MODEL,
  DEFAULT_VOICE_DRAFT,
  draftFromSettings,
  enginePatch,
  localSttModelId,
  localSttSelectValue,
  needsLocalReadiness,
  onboardingVoiceValid,
  parseEngineArgs,
  prepareOptionsForDraft,
  sttTestSettings,
  ttsTestSettings,
  validateEngine,
  validateSttDraft,
  validateTtsDraft,
  voiceDirty,
  voicePatchFromDraft,
} from "../../src/renderer/src/components/screens/voice";

function settings(partial: Partial<ServerSettings> = {}): ServerSettings {
  return {
    voice: {
      provider: "phonon",
      voice: "Noa",
      language: "es",
      speed: 1.2,
      engines: ["phonon", "openai", "piper"],
      openai: {
        baseUrl: "https://api.example.test/v1",
        model: "tts-1",
        voice: "alloy",
        format: "mp3",
        hasKey: true,
      },
      models: {
        stt: { state: "downloading", progress: 0.42, model: "cohere-transcribe-2.0-nano", error: "" },
        tts: { state: "ready", progress: null, model: "phonon", error: "" },
      },
    },
    stt: {
      provider: "auto",
      language: "es",
      model: "",
      baseUrl: "",
      hasKey: true,
    },
    memory: {
      embedder: { provider: "local", baseUrl: "", model: "", hasKey: false },
      reranker: { provider: "local", baseUrl: "", model: "", hasKey: false },
      models: {
        embedder: {
          state: "idle",
          progress: null,
          model: "onnx-community/Qwen3-Embedding-0.6B-ONNX",
          error: "",
        },
        reranker: {
          state: "idle",
          progress: null,
          model: "onnx-community/Qwen3-Reranker-0.6B-ONNX",
          error: "",
        },
      },
    },
    compactionThreshold: 0.75,
    telemetry: { enabled: true },
    ...partial,
  };
}

describe("voice settings", () => {
  it("builds a draft from the server snapshot and falls back to defaults", () => {
    const draft = draftFromSettings(settings());
    expect(draft).toMatchObject({
      engine: "phonon",
      style: "Noa",
      language: "es",
      speed: 1.2,
      openaiBaseUrl: "https://api.example.test/v1",
      openaiHasKey: true,
      sttProvider: "auto",
      sttHasKey: true,
    });
    expect(voiceDirty(draft, settings())).toBe(false);

    const empty = draftFromSettings(
      settings({
        voice: {
          provider: "",
          voice: "",
          language: "",
          speed: 0,
          engines: [],
          openai: { baseUrl: "", model: "", voice: "alloy", format: "mp3", hasKey: false },
          models: {
            stt: { state: "idle", progress: null, model: "", error: "" },
            tts: { state: "idle", progress: null, model: "", error: "" },
          },
        },
        stt: { provider: "", language: "", model: "", baseUrl: "", hasKey: false },
      }),
    );
    expect(empty).toMatchObject({
      engine: "phonon",
      style: "",
      language: "en",
      speed: 1.0,
      engines: ["phonon", "openai"],
      sttProvider: "local",
    });

    const legacy = draftFromSettings(
      settings({
        voice: {
          ...settings().voice,
          provider: "supertonic",
          voice: "F1",
          speed: 1.3,
          engines: ["supertonic", "openai"],
        },
      }),
    );
    expect(legacy).toMatchObject({ engine: "phonon", style: "", speed: 1.3 });
  });

  it("builds patches for local, remote and external engines without leaking keys", () => {
    const base = draftFromSettings(settings());
    expect(voicePatchFromDraft(base).stt?.apiKey).toBeUndefined();
    expect(voicePatchFromDraft(base).voice?.openai?.apiKey).toBeUndefined();
    expect(voicePatchFromDraft({ ...base, sttClearKey: true }).stt?.apiKey).toBe("");
    expect(voicePatchFromDraft({ ...base, openaiClearKey: true }).voice?.openai?.apiKey).toBe("");
    expect(voiceDirty({ ...base, sttClearKey: true }, settings())).toBe(true);
    expect(voiceDirty({ ...base, openaiModel: "gpt-4o-mini-tts" }, settings())).toBe(true);

    const remote = {
      ...base,
      engine: "openai",
      openaiBaseUrl: " https://tts.example.test ",
      openaiModel: " gpt-4o-mini-tts ",
      openaiVoice: "nova",
      openaiFormat: "wav" as const,
      openaiApiKey: " sk-tts ",
      sttProvider: "openai",
      sttBaseUrl: " https://stt.example.test/v1 ",
      sttModel: "whisper-1",
      sttApiKey: "  sk-secret  ",
    };
    expect(voicePatchFromDraft(remote)).toEqual({
      voice: {
        provider: "openai",
        language: "es",
        speed: 1.2,
        openai: {
          baseUrl: "https://tts.example.test",
          model: "gpt-4o-mini-tts",
          voice: "nova",
          format: "wav",
          apiKey: "sk-tts",
        },
      },
      stt: {
        provider: "openai",
        language: "es",
        model: "whisper-1",
        baseUrl: "https://stt.example.test/v1",
        apiKey: "sk-secret",
      },
    });

    const external = { ...DEFAULT_VOICE_DRAFT, engine: "piper", engines: ["phonon", "piper"] };
    expect(voicePatchFromDraft(external).voice?.voice).toBeUndefined();
    expect(voicePatchFromDraft(external).voice?.provider).toBe("piper");
  });

  it("validates remote voice and transcription blocks and onboarding readiness", () => {
    expect(validateTtsDraft(DEFAULT_VOICE_DRAFT)).toBeNull();
    expect(validateTtsDraft({ ...DEFAULT_VOICE_DRAFT, engine: "openai" })).toBe(
      "settings.voiceOpenAiUrlRequired",
    );
    expect(
      validateTtsDraft({
        ...DEFAULT_VOICE_DRAFT,
        engine: "openai",
        openaiBaseUrl: "https://x.test",
      }),
    ).toBe("settings.voiceOpenAiModelRequired");
    expect(
      validateTtsDraft({
        ...DEFAULT_VOICE_DRAFT,
        engine: "openai",
        openaiBaseUrl: "https://x.test",
        openaiModel: "tts-1",
        openaiVoice: " ",
      }),
    ).toBe("settings.voiceOpenAiVoiceRequired");
    expect(
      validateTtsDraft({
        ...DEFAULT_VOICE_DRAFT,
        engine: "openai",
        openaiBaseUrl: "https://x.test",
        openaiModel: "tts-1",
        openaiVoice: "alloy",
      }),
    ).toBeNull();

    expect(validateSttDraft({ ...DEFAULT_VOICE_DRAFT, sttProvider: "openai" })).toBe(
      "settings.sttOpenAiUrlRequired",
    );
    expect(
      validateSttDraft({
        ...DEFAULT_VOICE_DRAFT,
        sttProvider: "openai",
        sttBaseUrl: "https://x.test/v1",
        sttModel: "whisper-1",
      }),
    ).toBeNull();

    expect(onboardingVoiceValid(DEFAULT_VOICE_DRAFT)).toBe(true);
    expect(onboardingVoiceValid({ ...DEFAULT_VOICE_DRAFT, sttProvider: "openai" })).toBe(false);
    expect(onboardingVoiceValid({ ...DEFAULT_VOICE_DRAFT, engine: "openai" })).toBe(false);
  });

  it("handles local model choices and readiness options", () => {
    expect(localSttModelId(DEFAULT_VOICE_DRAFT)).toBe(DEFAULT_STT_MODEL);
    expect(localSttSelectValue(DEFAULT_VOICE_DRAFT)).toBe(DEFAULT_STT_MODEL);
    expect(
      localSttSelectValue({ ...DEFAULT_VOICE_DRAFT, sttModel: "cohere-transcribe-2.0" }),
    ).toBe("cohere-transcribe-2.0");
    expect(
      localSttSelectValue({ ...DEFAULT_VOICE_DRAFT, sttModel: "Xenova/whisper-small" }),
    ).toBe(DEFAULT_STT_MODEL);
    expect(needsLocalReadiness(DEFAULT_VOICE_DRAFT)).toEqual({ stt: true, tts: true });
    expect(prepareOptionsForDraft(DEFAULT_VOICE_DRAFT)).toEqual({
      sttModel: DEFAULT_STT_MODEL,
      tts: true,
    });
    expect(
      prepareOptionsForDraft({
        ...DEFAULT_VOICE_DRAFT,
        sttProvider: "openai",
        engine: "openai",
      }),
    ).toEqual({});
  });

  it("builds test request settings from the draft without leaking untouched keys", () => {
    const draft = {
      ...draftFromSettings(settings()),
      engine: "openai",
      openaiBaseUrl: "https://tts.example.test",
      openaiModel: "tts-1",
      openaiVoice: "nova",
      openaiFormat: "wav" as const,
      sttProvider: "openai",
      sttBaseUrl: "https://stt.example.test/v1",
      sttModel: "whisper-1",
      sttLanguage: "es",
    };
    expect(ttsTestSettings(draft).openai?.apiKey).toBeUndefined();
    expect(sttTestSettings(draft).apiKey).toBeUndefined();
    expect(sttTestSettings({ ...draft, sttApiKey: "sk" }).apiKey).toBe("sk");
    expect(ttsTestSettings({ ...draft, openaiApiKey: "sk-tts" }).openai?.apiKey).toBe("sk-tts");
    expect(
      sttTestSettings({ ...DEFAULT_VOICE_DRAFT, sttProvider: "local", sttModel: "" }).model,
    ).toBe(DEFAULT_STT_MODEL);
  });

  it("parses engine arguments and rejects invalid engines", () => {
    expect(parseEngineArgs("-t\n{text}\n\n --write-media \n{output}\n")).toEqual([
      "-t",
      "{text}",
      "--write-media",
      "{output}",
    ]);
    expect(validateEngine({ name: "piper", command: "piper", args: "-t\n{output}", format: "wav" })).toBeNull();
    expect(validateEngine({ name: "phonon", command: "piper", args: "{output}", format: "wav" })).toBe(
      "settings.voiceEngineNameInvalid",
    );
    expect(validateEngine({ name: "piper", command: " ", args: "{output}", format: "wav" })).toBe(
      "settings.voiceEngineCommandRequired",
    );
    expect(validateEngine({ name: "piper", command: "piper", args: "-t\n{text}", format: "wav" })).toBe(
      "settings.voiceEngineOutputRequired",
    );
    expect(
      enginePatch({ name: " piper ", command: " piper ", args: "-t\n{text}\n{output}", format: "mp3" }),
    ).toEqual({ name: "piper", command: "piper", args: ["-t", "{text}", "{output}"], format: "mp3" });
  });
});

describe("server settings parsing", () => {
  it("parses voice models and remote fields leniently and defaults older servers", () => {
    const parsed = parseServerSettings({
      provider: { name: "oc-go", baseURL: "https://example.test/v1" },
      model: "oc-go/model",
      fallback: "backup/model",
      fallbackReasoning: "low",
      contextWindow: 200000,
      fallbackContextWindow: 64000,
      fallbackContextWindowOverride: 32000,
      voice: {
        provider: "openai",
        voice: "Noa",
        language: "en",
        speed: 1.0,
        engines: ["phonon", "openai"],
        openai: {
          baseUrl: "https://api.example.test/v1",
          model: "tts-1",
          voice: "nova",
          format: "wav",
          hasKey: true,
        },
        models: {
          stt: { state: "downloading", progress: 0.42, model: "cohere-transcribe-2.0-nano" },
          tts: { state: "error", error: "network down", model: "phonon" },
        },
      },
      stt: {
        provider: "openai",
        language: "es",
        model: "whisper-1",
        baseUrl: "https://stt.example.test/v1",
        hasKey: true,
      },
    });
    expect(parsed?.voice.openai.hasKey).toBe(true);
    expect(parsed?.voice.models.stt).toEqual({
      state: "downloading",
      progress: 0.42,
      model: "cohere-transcribe-2.0-nano",
      error: "",
    });
    expect(parsed?.voice.models.tts.error).toBe("network down");
    expect(parsed?.stt.baseUrl).toBe("https://stt.example.test/v1");
    expect(JSON.stringify(parsed)).not.toContain("apiKey");
    expect(parsed).not.toHaveProperty("provider");
    expect(parsed?.compactionThreshold).toBe(0.8);
    expect(parsed?.telemetry).toEqual({ enabled: true });

    const legacy = parseServerSettings({
      dateFormat: "iso",
      voice: { provider: "supertonic", voice: "F1", language: "en", speed: 1.3, engines: [] },
      stt: { provider: "local", language: "", model: "", hasKey: false },
    });
    expect(legacy?.voice.openai).toEqual({
      baseUrl: "",
      model: "",
      voice: "alloy",
      format: "mp3",
      hasKey: false,
    });
    expect(legacy?.voice.models.stt.state).toBe("idle");
    expect(legacy?.stt.baseUrl).toBe("");
    expect(legacy?.compactionThreshold).toBe(0.8);
  });
});

describe("context tuning", () => {
  it("parses the context override and computes compaction values", () => {
    expect(parseContextOverride("")).toEqual({ ok: true, value: null });
    expect(parseContextOverride("8192")).toEqual({ ok: true, value: 8192 });
    expect(parseContextOverride("999")).toEqual({ ok: false });
    expect(parseContextOverride("10000001")).toEqual({ ok: false });
    expect(parseContextOverride("12.5")).toEqual({ ok: false });
    expect(parseContextOverride("abc")).toEqual({ ok: false });
    expect(compactionTrigger(128000, 0.8)).toBe(102400);
    expect(formatTokens(102400, "en")).toBe("102,400");
    expect(formatTokens(102400, "es")).toBe("102.400");
  });
});
