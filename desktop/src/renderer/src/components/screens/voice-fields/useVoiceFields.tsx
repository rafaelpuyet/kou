import { useEffect, useRef, useState } from "react";
import { useI18n, type MessageKey } from "../../../i18n";
import { useVoiceRecording } from "../../chat/useVoiceRecording";
import {
  OPENAI_STT_PLACEHOLDER,
  OPENAI_TTS_PROVIDER,
  isLocalSttPreset,
  localSttModelId,
  localSttSelectValue,
  phononVoicesFor,
  validateSttDraft,
  validateTtsDraft,
  type VoiceDraft,
} from "../voice";
import { statusForModel } from "./chip";
import { STT_LANGUAGES, TTS_LANGUAGES, type VoiceFieldsProps } from "./types";

export function useVoiceFields({
  draft,
  disabled = false,
  models,
  onChange,
  onPrepare,
  testVoice,
  testStt,
}: Omit<VoiceFieldsProps, "idPrefix">) {
  const { t } = useI18n();
  const isPhonon = draft.engine === "phonon";
  const isOpenAiTts = draft.engine === OPENAI_TTS_PROVIDER;
  const languageVoices = phononVoicesFor(draft.language);
  const styles =
    draft.style === "" || languageVoices.includes(draft.style)
      ? ["", ...languageVoices]
      : [draft.style, "", ...languageVoices];
  const languages = TTS_LANGUAGES.some((entry) => entry.code === draft.language)
    ? TTS_LANGUAGES
    : [{ code: draft.language, label: draft.language.trim() || "en" }, ...TTS_LANGUAGES];
  const sttLanguages =
    draft.sttLanguage.trim() === "" ||
    STT_LANGUAGES.some((entry) => entry.code === draft.sttLanguage)
      ? STT_LANGUAGES
      : [{ code: draft.sttLanguage, label: draft.sttLanguage }, ...STT_LANGUAGES];
  const sttProvider = draft.sttProvider || "local";
  const sttHintKey: MessageKey =
    sttProvider === "local"
      ? "settings.sttLocalHint"
      : sttProvider === "openai"
        ? "settings.sttOpenAiHint"
        : "settings.sttAutoHint";
  const sttKeyLabel = t("settings.sttApiKeyGeneric");
  const sttModelPlaceholder = OPENAI_STT_PLACEHOLDER;
  const ttsInvalid = validateTtsDraft(draft);
  const sttInvalid = validateSttDraft(draft);
  const localSttValue = localSttSelectValue(draft);
  const localSttExpected = localSttModelId(draft);
  const sttStatus = statusForModel(models?.stt, localSttExpected);
  const ttsStatus = statusForModel(models?.tts, "phonon");

  const [ttsTesting, setTtsTesting] = useState(false);
  const [ttsResult, setTtsResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testText, setTestText] = useState("");
  const [sttTesting, setSttTesting] = useState(false);
  const [sttResult, setSttResult] = useState<{ ok: boolean; text: string } | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const voiceRecording = useVoiceRecording({ withLevels: false });

  function stopAudio() {
    if (audioRef.current) {
      try {
        audioRef.current.pause();
      } catch {
        // Audio element was already released.
      }
      audioRef.current = null;
    }
    if (audioUrlRef.current) {
      try {
        URL.revokeObjectURL(audioUrlRef.current);
      } catch {
        // Object URL was already released.
      }
      audioUrlRef.current = null;
    }
  }

  useEffect(() => () => stopAudio(), []);

  async function playBytes(bytes: Uint8Array, format: "mp3" | "wav") {
    stopAudio();
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
    if (typeof Audio === "undefined") return;
    try {
      const blob = new Blob([bytes as unknown as BlobPart], {
        type: format === "wav" ? "audio/wav" : "audio/mpeg",
      });
      const url = URL.createObjectURL(blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audioRef.current = audio;
      await audio.play();
    } catch {
      // Autoplay or audio support may be unavailable; the result is still reported.
    }
  }

  async function runVoiceTest() {
    if (!testVoice || ttsTesting) return;
    setTtsTesting(true);
    setTtsResult(null);
    try {
      const text = testText.trim() || t("settings.voiceTestText");
      const outcome = await testVoice(draft, text);
      if (outcome.ok) {
        await playBytes(outcome.audio, outcome.format);
        setTtsResult({ ok: true, text: t("settings.voiceTestOk") });
      } else {
        setTtsResult({ ok: false, text: t("settings.voiceTestFail", { error: outcome.error }) });
      }
    } catch (caught) {
      setTtsResult({
        ok: false,
        text: t("settings.voiceTestFail", {
          error: caught instanceof Error ? caught.message : String(caught),
        }),
      });
    } finally {
      setTtsTesting(false);
    }
  }

  async function transcribeSample(bytes: Uint8Array) {
    if (!testStt) return;
    setSttTesting(true);
    setSttResult(null);
    try {
      const outcome = await testStt(draft, bytes, "test.wav");
      if (outcome.ok) {
        const text = outcome.text.trim() === "" ? t("settings.sttTestEmpty") : outcome.text.trim();
        setSttResult({ ok: true, text: t("settings.sttTestResult", { text }) });
      } else {
        setSttResult({ ok: false, text: t("settings.sttTestFail", { error: outcome.error }) });
      }
    } catch (caught) {
      setSttResult({
        ok: false,
        text: t("settings.sttTestFail", {
          error: caught instanceof Error ? caught.message : String(caught),
        }),
      });
    } finally {
      setSttTesting(false);
    }
  }

  async function startSttTest() {
    if (!testStt || sttTesting || voiceRecording.recording) return;
    setSttResult(null);
    const started = await voiceRecording.start();
    if (!started) {
      setSttResult({ ok: false, text: t("settings.sttTestMicError") });
    }
  }

  async function stopAndTranscribe() {
    const result = await voiceRecording.stop();
    if (!result) return;
    void transcribeSample(result.bytes);
  }

  function changeLanguage(language: string) {
    const voices = phononVoicesFor(language);
    const clearStyle = draft.style.trim() !== "" && !voices.includes(draft.style);
    onChange(clearStyle ? { language, style: "" } : { language });
  }

  function changeSttProvider(provider: string) {
    const patch: Partial<VoiceDraft> = { sttProvider: provider };
    const model = draft.sttModel.trim();
    const previous = draft.sttProvider || "local";
    if (provider === "local") {
      if (model !== "" && !isLocalSttPreset(model)) patch.sttModel = "";
    } else if (previous === "local" && model !== "") {
      patch.sttModel = "";
    }
    onChange(patch);
  }

  return {
    changeLanguage,
    changeSttProvider,
    disabled,
    draft,
    isOpenAiTts,
    isPhonon,
    languages,
    localSttExpected,
    localSttValue,
    onChange,
    onPrepare,
    runVoiceTest,
    setTestText,
    startSttTest,
    stopAndTranscribe,
    sttHintKey,
    sttInvalid,
    sttKeyLabel,
    sttLanguages,
    sttModelPlaceholder,
    sttProvider,
    sttResult,
    sttStatus,
    sttTesting,
    styles,
    t,
    testStt,
    testText,
    testVoice,
    ttsInvalid,
    ttsResult,
    ttsStatus,
    ttsTesting,
    voiceRecording,
  };
}
