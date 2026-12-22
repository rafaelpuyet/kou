import type { VoiceModelsStatus } from "../../../api/models";
import type { VoiceDraft } from "../voice";

export const TTS_LANGUAGES: { code: string; label: string }[] = [
  { code: "en", label: "English" },
  { code: "es", label: "Español" },
  { code: "fr", label: "Français" },
  { code: "de", label: "Deutsch" },
  { code: "pt", label: "Português" },
];

export const STT_LANGUAGES: { code: string; label: string }[] = [
  { code: "en", label: "English" },
  { code: "es", label: "Español" },
  { code: "fr", label: "Français" },
  { code: "pt", label: "Português" },
  { code: "de", label: "Deutsch" },
  { code: "it", label: "Italiano" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
  { code: "zh", label: "中文" },
  { code: "ru", label: "Русский" },
];

export type VoiceTestOutcome =
  | { ok: true; audio: Uint8Array; format: "mp3" | "wav" }
  | { ok: false; error: string };

export type SttTestOutcome =
  | { ok: true; text: string; provider?: string }
  | { ok: false; error: string };

export interface VoiceFieldsProps {
  idPrefix: string;
  draft: VoiceDraft;
  disabled?: boolean;
  models?: VoiceModelsStatus;
  onChange: (patch: Partial<VoiceDraft>) => void;
  onPrepare?: (options: { sttModel?: string; tts?: boolean }) => void;
  testVoice?: (draft: VoiceDraft, text: string) => Promise<VoiceTestOutcome>;
  testStt?: (
    draft: VoiceDraft,
    audio: Uint8Array,
    filename: string,
  ) => Promise<SttTestOutcome>;
}
