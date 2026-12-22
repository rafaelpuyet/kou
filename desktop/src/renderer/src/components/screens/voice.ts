// Pure state and patch helpers for the voice (TTS) and transcription (STT) settings.
import type { ServerSettings, VoiceModelsStatus } from "../../api/models";
import type { SttTestDraftPatch, VoiceTestDraftPatch } from "../../api/client";

export const DEFAULT_SPEECH_STYLE = "";
export const DEFAULT_SPEECH_LANGUAGE = "en";
export const DEFAULT_SPEECH_SPEED = 1.0;
/** Catalog voices offered per language; the empty value uses the model's default voice. */
export const PHONON_VOICES: Readonly<Record<string, readonly string[]>> = {
  en: ["Zoey", "Juniper", "Easton", "Micah"],
  es: ["Noa", "Lucía-Sol", "Iker", "Marcos"],
  fr: ["Noémie", "Coralie", "Augustin", "Arnaud"],
  de: ["Nele", "Jette", "Anton", "Mirko"],
  pt: ["Manuela-Lu", "Isadora", "Davi", "Igor"],
};
const LEGACY_VOICE_STYLE = /^[FM][1-5]$/;
export function phononVoicesFor(language: string): readonly string[] {
  return PHONON_VOICES[language] ?? PHONON_VOICES.en ?? [];
}
export const STT_PROVIDERS = ["local", "openai", "auto"] as const;
export const OPENAI_TTS_PROVIDER = "openai";
export const DEFAULT_STT_MODEL = "cohere-transcribe-2.0-nano";
export const LOCAL_STT_MODELS = [
  { id: "cohere-transcribe-2.0-nano", label: "Cohere Transcribe 2 Nano", size: "500 MB" },
  { id: "cohere-transcribe-2.0", label: "Cohere Transcribe 2 (2B)", size: "2.2 GB" },
] as const;
export const OPENAI_STT_PLACEHOLDER = "whisper-1";
export const OPENAI_TTS_BASE_URL_PLACEHOLDER = "https://api.openai.com/v1";
export const OPENAI_TTS_MODEL_PLACEHOLDER = "tts-1";
export const OPENAI_TTS_VOICE_PLACEHOLDER = "alloy";

export interface VoiceDraft {
  engine: string;
  style: string;
  language: string;
  speed: number;
  engines: string[];
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiHasKey: boolean;
  openaiClearKey: boolean;
  openaiModel: string;
  openaiVoice: string;
  openaiFormat: "mp3" | "wav";
  sttProvider: string;
  sttLanguage: string;
  sttModel: string;
  sttBaseUrl: string;
  sttApiKey: string;
  sttHasKey: boolean;
  sttClearKey: boolean;
}

export interface EngineDraft {
  name: string;
  command: string;
  args: string;
  format: "mp3" | "wav";
}

export const DEFAULT_VOICE_DRAFT: VoiceDraft = {
  engine: "phonon",
  style: DEFAULT_SPEECH_STYLE,
  language: DEFAULT_SPEECH_LANGUAGE,
  speed: DEFAULT_SPEECH_SPEED,
  engines: ["phonon", OPENAI_TTS_PROVIDER],
  openaiBaseUrl: "",
  openaiApiKey: "",
  openaiHasKey: false,
  openaiClearKey: false,
  openaiModel: "",
  openaiVoice: "alloy",
  openaiFormat: "mp3",
  sttProvider: "local",
  sttLanguage: "",
  sttModel: "",
  sttBaseUrl: "",
  sttApiKey: "",
  sttHasKey: false,
  sttClearKey: false,
};

export function isLocalSttPreset(model: string): boolean {
  return LOCAL_STT_MODELS.some((entry) => entry.id === model);
}

export function localSttModelId(draft: VoiceDraft): string {
  const model = draft.sttModel.trim();
  return isLocalSttPreset(model) ? model : DEFAULT_STT_MODEL;
}

export function localSttSelectValue(draft: VoiceDraft): string {
  return localSttModelId(draft);
}

export function draftFromSettings(settings: ServerSettings): VoiceDraft {
  const listed = settings.voice.engines.length > 0
    ? settings.voice.engines
    : ["phonon", OPENAI_TTS_PROVIDER];
  const engines = [...new Set(listed.map((name) => (name === "supertonic" || name.trim() === "" ? "phonon" : name)))];
  const rawEngine = settings.voice.provider || "phonon";
  const engine = rawEngine === "supertonic" ? "phonon" : rawEngine;
  const sttProvider = settings.stt.provider || "local";
  const sttModel = settings.stt.model;
  const rawStyle = settings.voice.voice || DEFAULT_SPEECH_STYLE;
  const style = engine === "phonon" && LEGACY_VOICE_STYLE.test(rawStyle) ? DEFAULT_SPEECH_STYLE : rawStyle;
  return {
    engine: engines.includes(engine) ? engine : engines[0] ?? "phonon",
    style,
    language: settings.voice.language || DEFAULT_SPEECH_LANGUAGE,
    speed: settings.voice.speed > 0 ? settings.voice.speed : DEFAULT_SPEECH_SPEED,
    engines: engines.includes(engine) ? engines : [...engines, engine],
    openaiBaseUrl: settings.voice.openai.baseUrl,
    openaiApiKey: "",
    openaiHasKey: settings.voice.openai.hasKey,
    openaiClearKey: false,
    openaiModel: settings.voice.openai.model,
    openaiVoice: settings.voice.openai.voice || "alloy",
    openaiFormat: settings.voice.openai.format,
    sttProvider,
    sttLanguage: settings.stt.language,
    sttModel,
    sttBaseUrl: settings.stt.baseUrl,
    sttApiKey: "",
    sttHasKey: settings.stt.hasKey,
    sttClearKey: false,
  };
}

export function parseEngineArgs(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export type EngineErrorKey =
  | "settings.voiceEngineNameInvalid"
  | "settings.voiceEngineCommandRequired"
  | "settings.voiceEngineOutputRequired";

export type VoiceValidationKey =
  | "settings.voiceOpenAiUrlRequired"
  | "settings.voiceOpenAiModelRequired"
  | "settings.voiceOpenAiVoiceRequired"
  | "settings.sttOpenAiUrlRequired"
  | "settings.sttOpenAiModelRequired";

export function validateEngine(draft: EngineDraft): EngineErrorKey | null {
  const name = draft.name.trim();
  if (name === "" || name === "phonon" || name === OPENAI_TTS_PROVIDER || /\s/.test(name)) {
    return "settings.voiceEngineNameInvalid";
  }
  if (draft.command.trim() === "") return "settings.voiceEngineCommandRequired";
  if (!parseEngineArgs(draft.args).some((arg) => arg.includes("{output}"))) {
    return "settings.voiceEngineOutputRequired";
  }
  return null;
}

export function enginePatch(draft: EngineDraft): {
  name: string;
  command: string;
  args: string[];
  format: "mp3" | "wav";
} {
  return {
    name: draft.name.trim(),
    command: draft.command.trim(),
    args: parseEngineArgs(draft.args),
    format: draft.format,
  };
}

export function validateTtsDraft(draft: VoiceDraft): VoiceValidationKey | null {
  if (draft.engine !== OPENAI_TTS_PROVIDER) return null;
  if (draft.openaiBaseUrl.trim() === "") return "settings.voiceOpenAiUrlRequired";
  if (draft.openaiModel.trim() === "") return "settings.voiceOpenAiModelRequired";
  if (draft.openaiVoice.trim() === "") return "settings.voiceOpenAiVoiceRequired";
  return null;
}

export function validateSttDraft(draft: VoiceDraft): VoiceValidationKey | null {
  const provider = draft.sttProvider || "local";
  if (provider === "openai") {
    if (draft.sttBaseUrl.trim() === "") return "settings.sttOpenAiUrlRequired";
    if (draft.sttModel.trim() === "") return "settings.sttOpenAiModelRequired";
    return null;
  }
  return null;
}

/** Both onboarding blocks are mandatory: local defaults are valid, remote needs its fields. */
export function onboardingVoiceValid(draft: VoiceDraft): boolean {
  return validateTtsDraft(draft) === null && validateSttDraft(draft) === null;
}

export function needsLocalReadiness(draft: VoiceDraft): { stt: boolean; tts: boolean } {
  return {
    stt: (draft.sttProvider || "local") === "local",
    tts: (draft.engine || "phonon") === "phonon",
  };
}

export function prepareOptionsForDraft(draft: VoiceDraft): { sttModel?: string; tts?: boolean } {
  const readiness = needsLocalReadiness(draft);
  const options: { sttModel?: string; tts?: boolean } = {};
  if (readiness.stt) options.sttModel = localSttModelId(draft);
  if (readiness.tts) options.tts = true;
  return options;
}

export interface VoicePatch {
  voice?: {
    provider?: string;
    voice?: string;
    language?: string;
    speed?: number;
    openai?: {
      baseUrl?: string;
      apiKey?: string;
      model?: string;
      voice?: string;
      format?: "mp3" | "wav";
    };
  };
  stt?: {
    provider?: string;
    language?: string;
    model?: string;
    baseUrl?: string;
    apiKey?: string;
  };
}

export function voicePatchFromDraft(draft: VoiceDraft): VoicePatch {
  const provider = draft.engine.trim() || "phonon";
  const openai: NonNullable<NonNullable<VoicePatch["voice"]>["openai"]> = {
    baseUrl: draft.openaiBaseUrl.trim(),
    model: draft.openaiModel.trim(),
    voice: draft.openaiVoice.trim() || "alloy",
    format: draft.openaiFormat,
  };
  if (draft.openaiClearKey) openai.apiKey = "";
  else if (draft.openaiApiKey.trim() !== "") openai.apiKey = draft.openaiApiKey.trim();
  const voice: NonNullable<VoicePatch["voice"]> = {
    provider,
    language: draft.language.trim() || DEFAULT_SPEECH_LANGUAGE,
    speed: Math.min(3, Math.max(0.5, draft.speed)),
    openai,
  };
  if (provider === "phonon") {
    voice.voice = draft.style.trim();
  }
  const sttProvider = draft.sttProvider || "local";
  const stt: NonNullable<VoicePatch["stt"]> = {
    provider: sttProvider,
    language: draft.sttLanguage.trim(),
    model: sttProvider === "local" ? localSttModelId(draft) : draft.sttModel.trim(),
    baseUrl: draft.sttBaseUrl.trim(),
  };
  if (draft.sttClearKey) stt.apiKey = "";
  else if (draft.sttApiKey.trim() !== "") stt.apiKey = draft.sttApiKey.trim();
  return { voice, stt };
}

export function ttsTestSettings(draft: VoiceDraft): VoiceTestDraftPatch {
  const openai: NonNullable<VoiceTestDraftPatch["openai"]> = {
    baseUrl: draft.openaiBaseUrl.trim(),
    model: draft.openaiModel.trim(),
    voice: draft.openaiVoice.trim() || "alloy",
    format: draft.openaiFormat,
  };
  if (draft.openaiClearKey) openai.apiKey = "";
  else if (draft.openaiApiKey.trim() !== "") openai.apiKey = draft.openaiApiKey.trim();
  return {
    provider: draft.engine.trim() || "phonon",
    voice: draft.style.trim(),
    language: draft.language.trim() || DEFAULT_SPEECH_LANGUAGE,
    speed: Math.min(3, Math.max(0.5, draft.speed)),
    openai,
  };
}

export function sttTestSettings(draft: VoiceDraft): SttTestDraftPatch {
  const provider = draft.sttProvider || "local";
  const model = provider === "local"
    ? localSttModelId(draft)
    : draft.sttModel.trim();
  const out: SttTestDraftPatch = {
    provider,
    language: draft.sttLanguage.trim(),
    model,
    baseUrl: draft.sttBaseUrl.trim(),
  };
  if (draft.sttClearKey) out.apiKey = "";
  else if (draft.sttApiKey.trim() !== "") out.apiKey = draft.sttApiKey.trim();
  return out;
}

export function voiceDirty(draft: VoiceDraft, settings: ServerSettings): boolean {
  const base = draftFromSettings(settings);
  return (
    draft.engine !== base.engine ||
    draft.style !== base.style ||
    draft.language.trim() !== base.language.trim() ||
    Math.abs(draft.speed - base.speed) > 1e-9 ||
    draft.openaiBaseUrl.trim() !== base.openaiBaseUrl.trim() ||
    draft.openaiModel.trim() !== base.openaiModel.trim() ||
    draft.openaiVoice.trim() !== base.openaiVoice.trim() ||
    draft.openaiFormat !== base.openaiFormat ||
    draft.openaiApiKey.trim() !== "" ||
    draft.openaiClearKey ||
    draft.sttProvider !== base.sttProvider ||
    draft.sttLanguage.trim() !== base.sttLanguage.trim() ||
    draft.sttModel.trim() !== base.sttModel.trim() ||
    draft.sttBaseUrl.trim() !== base.sttBaseUrl.trim() ||
    draft.sttApiKey.trim() !== "" ||
    draft.sttClearKey
  );
}

export function voiceModelsOf(settings: ServerSettings | null | undefined): VoiceModelsStatus | undefined {
  return settings?.voice.models;
}
