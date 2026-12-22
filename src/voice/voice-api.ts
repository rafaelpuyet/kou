// Handlers behind the voice test and preparation endpoints. Kept separate from the HTTP
// channel so the draft-merging rules can be unit tested without a server.
import { transcribeAudio } from "./transcribe.js";
import type { SttProvider, TranscribeResult, TranscribeRuntimeSettings } from "./transcribe.js";
import { openAiVoiceSettings, testSynthesize } from "./speak.js";
import type { SpeechFormat, VoiceSettings } from "./speak.js";
import type { VoiceModelsStatus } from "./provisioning.js";

export interface VoiceTestSettings {
  provider?: string;
  voice?: string;
  language?: string;
  speed?: number;
  openai?: {
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    voice?: string;
    format?: string;
  };
}

export interface SttTestSettings {
  provider?: string;
  language?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

export type VoiceTestResult =
  | { ok: true; audio: Uint8Array; format: SpeechFormat }
  | { ok: false; error: string };

export type TranscribeTestResult =
  | { ok: true; text: string; provider?: string }
  | { ok: false; error: string };

export interface VoiceHandlersDeps {
  dataDir: string;
  voiceSettings: () => VoiceSettings;
  sttSettings: () => TranscribeRuntimeSettings;
  models: () => VoiceModelsStatus;
  prepare?: (opts: { sttModel?: string; tts?: boolean }) => VoiceModelsStatus;
  /** Test seams. */
  runSpeak?: typeof testSynthesize;
  runTranscribe?: typeof transcribeAudio;
}

export interface VoiceHandlers {
  testSpeak: (text: string, settings: VoiceTestSettings) => Promise<VoiceTestResult>;
  testTranscribe: (
    audio: Uint8Array,
    filename: string,
    settings: SttTestSettings,
  ) => Promise<TranscribeTestResult>;
  prepare: (opts: { sttModel?: string; tts?: boolean }) => VoiceModelsStatus;
}

const STT_PROVIDER_SET: ReadonlySet<string> = new Set(["local", "openai", "auto"]);

function trimOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

export function mergeVoiceTestSettings(base: VoiceSettings, draft: VoiceTestSettings): VoiceSettings {
  const openAiBase = openAiVoiceSettings(base);
  const openAiDraft = draft.openai ?? {};
  const format: SpeechFormat =
    openAiDraft.format === "wav"
      ? "wav"
      : openAiDraft.format === "mp3"
        ? "mp3"
        : openAiBase.format;
  const speed =
    typeof draft.speed === "number" && Number.isFinite(draft.speed)
      ? Math.min(3, Math.max(0.5, draft.speed))
      : base.speed;
  return {
    ...base,
    provider: trimOr(draft.provider, base.provider) || base.provider,
    voice: draft.voice !== undefined ? trimOr(draft.voice, "") : base.voice,
    language: draft.language !== undefined ? trimOr(draft.language, base.language) || base.language : base.language,
    speed,
    openai: {
      baseUrl: openAiDraft.baseUrl !== undefined ? trimOr(openAiDraft.baseUrl, "") : openAiBase.baseUrl,
      apiKey: openAiDraft.apiKey !== undefined ? trimOr(openAiDraft.apiKey, "") : openAiBase.apiKey,
      model: openAiDraft.model !== undefined ? trimOr(openAiDraft.model, "") : openAiBase.model,
      voice: openAiDraft.voice !== undefined ? trimOr(openAiDraft.voice, "") || "alloy" : openAiBase.voice,
      format,
    },
  };
}

export function mergeSttTestSettings(
  base: TranscribeRuntimeSettings,
  draft: SttTestSettings,
): TranscribeRuntimeSettings {
  const out: TranscribeRuntimeSettings = { ...base };
  if (draft.provider !== undefined) {
    const provider = draft.provider.trim().toLowerCase();
    if (STT_PROVIDER_SET.has(provider)) out.provider = provider as SttProvider;
  }
  if (draft.language !== undefined) out.language = draft.language.trim();
  if (draft.model !== undefined) out.model = draft.model.trim();
  if (draft.baseUrl !== undefined) out.baseUrl = draft.baseUrl.trim();
  if (draft.apiKey !== undefined) out.apiKey = draft.apiKey.trim();
  return out;
}

export function createVoiceHandlers(deps: VoiceHandlersDeps): VoiceHandlers {
  const speak = deps.runSpeak ?? testSynthesize;
  const transcribe = deps.runTranscribe ?? transcribeAudio;
  return {
    testSpeak: async (text, draft) => {
      const clean = (text ?? "").trim();
      if (clean === "") return { ok: false, error: "empty text: nothing to synthesize" };
      if (clean.length > 5000) return { ok: false, error: `text of ${clean.length} chars exceeds the 5000 max` };
      const effective = mergeVoiceTestSettings(deps.voiceSettings(), draft ?? {});
      try {
        const result = await speak(clean, effective, deps.dataDir);
        if (!result.ok) return { ok: false, error: result.error };
        return { ok: true, audio: result.audio, format: result.format };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    testTranscribe: async (audio, filename, draft) => {
      if (audio.byteLength === 0) return { ok: false, error: "empty audio: nothing to transcribe" };
      const effective = mergeSttTestSettings(deps.sttSettings(), draft ?? {});
      try {
        const result: TranscribeResult = await transcribe(audio, {
          filename: (filename ?? "").trim() || "test.wav",
          ...effective,
          fallback: false,
        });
        if (!result.ok) return { ok: false, error: result.message };
        return {
          ok: true,
          text: result.text,
          ...(result.provider !== undefined ? { provider: result.provider } : {}),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    prepare: (opts) => (deps.prepare !== undefined ? deps.prepare(opts) : deps.models()),
  };
}
