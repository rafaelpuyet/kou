import { speechFormat } from "./openai-compatible.js";

export const DEFAULT_PHONON_VOICE = "";
export const DEFAULT_SPEECH_LANGUAGE = "en";

/** Natural speaking rate; values above or below map to Phonon's duration_delta. */
export const DEFAULT_SPEECH_SPEED = 1.0;

export type SpeechFormat = "mp3" | "wav";

/** One external engine: it writes the audio file named by `{output}`. */
export interface VoiceProvider {
  command: string;
  args: string[];
  format: SpeechFormat;
}

export interface OpenAiVoiceSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  voice: string;
  format: SpeechFormat;
}

export interface VoiceSettings {
  /** `phonon` (default), `openai`, or a key of `providers`. */
  provider: string;
  /** Phonon catalog voice name; empty uses the model's default voice. */
  voice: string;
  language: string;
  speed: number;
  providers: Record<string, VoiceProvider>;
  openai?: OpenAiVoiceSettings;
}

export function defaultVoiceSettings(over: Partial<VoiceSettings> = {}): VoiceSettings {
  return {
    provider: "phonon",
    voice: "",
    language: DEFAULT_SPEECH_LANGUAGE,
    speed: DEFAULT_SPEECH_SPEED,
    providers: {},
    openai: { baseUrl: "", apiKey: "", model: "", voice: "alloy", format: "mp3" },
    ...over,
  };
}

export function openAiVoiceSettings(settings: VoiceSettings): OpenAiVoiceSettings {
  const source = settings.openai;
  return {
    baseUrl: (source?.baseUrl ?? "").trim(),
    apiKey: (source?.apiKey ?? "").trim(),
    model: (source?.model ?? "").trim(),
    voice: (source?.voice ?? "").trim() || "alloy",
    format: speechFormat(source?.format),
  };
}

export type TtsOk = {
  ok: true;
  path: string;
  bytes: number;
  voice: string;
  provider: string;
  format: SpeechFormat;
};
export type TtsDegraded = {
  ok: false;
  reason: "engine-unavailable" | "provider-failed";
  message: string;
};
export type TtsResult = TtsOk | TtsDegraded;

/** `<dataDir>/voice/<name>`: every engine writes there, so delivery has one shape. */
