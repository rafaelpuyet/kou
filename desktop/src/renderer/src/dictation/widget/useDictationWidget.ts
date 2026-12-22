import { useCallback, useRef, useState } from "react";
import { useDictationEffects } from "./useDictationEffects";
import type { DictationCommand, DictationPhase } from "../../../../shared/dictation";
import { useI18n } from "../../i18n";
import { useVoiceRecording } from "../../components/chat/useVoiceRecording";
import { getBridge } from "../../lib/bridge";
import { cleanAudio } from "../../lib/audioCleanup";
import { encodeWav } from "../../lib/voice";
import { DICTATION_SAMPLE_RATE, hasSpeech, joinDictationTexts, joinSamples, MIN_DICTATION_SECONDS, normalizePeak, splitFinalChunks } from "../helpers";
import { clearSavedDraft, DICTATION_RECORDER_OPTIONS, focusTargetWindow, localApi, prepareServerModel, releaseServerModel, transcribeWithRetry, type ErrorKey, type PendingDictation } from "./widgetHelpers";

export function useDictationWidget() {
  const { t } = useI18n();
  const [phase, setPhase] = useState<DictationPhase>("idle");
  const [draft, setDraft] = useState("");
  const [errorKey, setErrorKey] = useState<ErrorKey | null>(null);
  const [errorDetail, setErrorDetail] = useState("");
  const [recovered, setRecovered] = useState(false);
  const phaseRef = useRef<DictationPhase>("idle");
  const stopRequestedRef = useRef(false);
  const pendingRef = useRef<PendingDictation | null>(null);
  const recordedRef = useRef<Int16Array[] | null>(null);
  const targetWindowRef = useRef<number | null>(null);
  const runningRef = useRef(false);
  const mountedRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const currentPhase = (): DictationPhase => phaseRef.current;

  const report = useCallback((next: DictationPhase): Promise<void> => {
    const previous = phaseRef.current;
    phaseRef.current = next;
    setPhase(next);
    const kou = getBridge();
    const sent = kou ? kou.dictation.report(next).catch(() => undefined) : Promise.resolve();
    const wasActive = previous === "starting" || previous === "recording" || previous === "transcribing";
    const stillActive = next === "starting" || next === "recording" || next === "transcribing";
    if (wasActive && !stillActive) releaseServerModel();
    return sent;
  }, []);

  const handlePcm = useCallback((samples: Int16Array) => {
    recordedRef.current?.push(samples);
  }, []);

  const voice = useVoiceRecording({
    onPcm: handlePcm,
    recorderOptions: DICTATION_RECORDER_OPTIONS,
  });
  const voiceRef = useRef(voice);
  voiceRef.current = voice;

  const transcribePending = useCallback(async () => {
    const pending = pendingRef.current;
    if (!pending || runningRef.current) return;
    runningRef.current = true;
    if (phaseRef.current !== "transcribing") void report("transcribing");
    setErrorKey(null);
    setErrorDetail("");
    try {
      const api = await localApi();
      if (!mountedRef.current) return;
      if (!api) {
        setErrorKey("dictation.noLocal");
        setErrorDetail("");
        void report("failed");
        return;
      }
      while (pending.next < pending.audio.length) {
        const segment = pending.audio[pending.next];
        if (segment === undefined) break;
        const response = await transcribeWithRetry(api, segment);
        if (!mountedRef.current) return;
        if (response.ok) {
          pending.next += 1;
          const text = response.text.trim();
          if (text !== "") pending.texts.push(text);
          continue;
        }
        if (response.error === "no speech was recognized") {
          pending.next += 1;
          continue;
        }
        setErrorDetail(response.error);
        setErrorKey("dictation.failed");
        void report("failed");
        return;
      }
      const joined = joinDictationTexts(pending.texts).trim();
      if (joined === "") {
        pendingRef.current = null;
        setErrorKey("dictation.empty");
        setErrorDetail("no speech was recognized");
        void report("error");
        return;
      }
      let target: number | null = null;
      try {
        target = await api.dictationForeground();
      } catch {
        target = null;
      }
      if (!mountedRef.current) return;
      targetWindowRef.current = target;
      setDraft(joined);
      void report("review");
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorDetail(err instanceof Error ? err.message : String(err));
      setErrorKey("dictation.failed");
      void report("failed");
    } finally {
      runningRef.current = false;
    }
  }, [report]);

  const stopAndTranscribe = useCallback(async () => {
    if (phaseRef.current !== "recording") return;
    const result = voiceRef.current.stop();
    const parts = recordedRef.current ?? [];
    recordedRef.current = null;
    if (!result) {
      pendingRef.current = null;
      setErrorKey("dictation.failed");
      setErrorDetail("");
      void report("error");
      return;
    }
    void report("transcribing");
    if (!mountedRef.current) return;
    // The whole recording is transcribed after stopping, in long chunks cut at real pauses:
    // short pieces lack context and make the model confuse similar-sounding words. Quiet audio
    // is normalized before the cleanup chain so the filters do not lose precision on low levels;
    // the chain trims silences, filters rumble/hum/hiss, reduces steady noise (medium), gently
    // compresses and normalizes the peak again.
    const recorded = joinSamples(parts);
    const normalized = normalizePeak(recorded);
    const usable =
      recorded.length >= MIN_DICTATION_SECONDS * DICTATION_SAMPLE_RATE && hasSpeech(normalized);
    const audio = usable
      ? splitFinalChunks(cleanAudio(normalized))
          .filter((chunk) => hasSpeech(chunk))
          .map((chunk) => encodeWav(chunk))
      : [];
    pendingRef.current = {
      texts: [],
      audio,
      next: 0,
    };
    void transcribePending();
  }, [report, transcribePending]);

  const submitText = useCallback(
    async (text: string) => {
      const pending = pendingRef.current;
      const trimmed = text.trim();
      if (!pending || trimmed === "" || runningRef.current) return;
      runningRef.current = true;
      setErrorKey(null);
      setErrorDetail("");
      setRecovered(false);
      try {
        // The main process returns focus to the target window before resolving.
        await report("sending");
        if (!mountedRef.current) return;
        const api = await localApi();
        if (!mountedRef.current) return;
        if (!api) {
          setErrorKey("dictation.noLocal");
          setErrorDetail("");
          void report("review");
          return;
        }
        const typed = await api.dictationType(trimmed, false, targetWindowRef.current);
        if (!mountedRef.current) return;
        if (!typed.ok) {
          setErrorDetail(typed.error);
          setErrorKey(
            typed.error.includes("SendInput failed for keyboard input")
              ? "dictation.inputBlocked"
              : "dictation.failed",
          );
          void report("review");
          return;
        }
        pendingRef.current = null;
        targetWindowRef.current = null;
        clearSavedDraft();
        setDraft("");
        void report("done");
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorDetail(err instanceof Error ? err.message : String(err));
        setErrorKey("dictation.failed");
        void report("review");
      } finally {
        runningRef.current = false;
      }
    },
    [report],
  );

  const copyDraft = useCallback(() => {
    const text = draft.trim();
    if (text === "") return;
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  }, [draft]);

  const retry = useCallback(() => {
    if (phaseRef.current !== "failed") return;
    const pending = pendingRef.current;
    if (pending && pending.next < pending.audio.length) {
      prepareServerModel();
      void transcribePending();
    }
  }, [transcribePending]);

  const discard = useCallback(() => {
    if (phaseRef.current !== "failed") return;
    const target = targetWindowRef.current;
    targetWindowRef.current = null;
    pendingRef.current = null;
    clearSavedDraft();
    setDraft("");
    setErrorKey(null);
    setErrorDetail("");
    setRecovered(false);
    void report("idle").then(() => {
      if (target !== null) focusTargetWindow(target);
    });
  }, [report]);

  const beginRecording = useCallback(async () => {
    if (
      phaseRef.current === "starting" ||
      phaseRef.current === "recording" ||
      phaseRef.current === "transcribing" ||
      phaseRef.current === "review" ||
      phaseRef.current === "sending"
    ) {
      return;
    }
    stopRequestedRef.current = false;
    pendingRef.current = null;
    targetWindowRef.current = null;
    clearSavedDraft();
    setDraft("");
    setErrorKey(null);
    setErrorDetail("");
    setRecovered(false);
    void report("starting");
    // Warm the local STT model while the microphone starts so transcription is fast.
    prepareServerModel();
    recordedRef.current = [];
    let started = false;
    try {
      started = await voiceRef.current.start();
    } catch {
      started = false;
    }
    if (!mountedRef.current) return;
    if (!started) {
      recordedRef.current = null;
      if (currentPhase() === "starting") {
        setErrorKey("dictation.micDenied");
        void report("error");
      }
      return;
    }
    if (stopRequestedRef.current) {
      stopRequestedRef.current = false;
      if (currentPhase() === "starting") {
        void report("recording");
        await stopAndTranscribe();
      }
      return;
    }
    if (currentPhase() !== "starting") {
      // Cancelled while the microphone was starting.
      recordedRef.current = null;
      voiceRef.current.cancel();
      return;
    }
    void report("recording");
  }, [report, stopAndTranscribe]);

  const cancel = useCallback(() => {
    if (phaseRef.current !== "starting" && phaseRef.current !== "recording") return;
    stopRequestedRef.current = false;
    recordedRef.current = null;
    voiceRef.current.cancel();
    setErrorKey(null);
    setErrorDetail("");
    void report("idle");
  }, [report]);

  const cancelReview = useCallback(() => {
    if (phaseRef.current !== "review") return;
    const target = targetWindowRef.current;
    targetWindowRef.current = null;
    pendingRef.current = null;
    clearSavedDraft();
    setDraft("");
    setErrorKey(null);
    setErrorDetail("");
    setRecovered(false);
    void report("idle").then(() => {
      if (target !== null) focusTargetWindow(target);
    });
  }, [report]);

  const handleCommand = useCallback(
    (command: DictationCommand) => {
      if (command === "retry") {
        retry();
        return;
      }
      if (command === "start") {
        void beginRecording();
        return;
      }
      if (phaseRef.current === "starting") {
        stopRequestedRef.current = true;
        return;
      }
      if (phaseRef.current === "recording") {
        void stopAndTranscribe();
      }
    },
    [beginRecording, retry, stopAndTranscribe],
  );



  useDictationEffects({
    report,
    handleCommand,
    phase,
    draft,
    setDraft,
    setRecovered,
    phaseRef,
    pendingRef,
    recordedRef,
    mountedRef,
    inputRef,
    panelRef,
    voiceRef,
  });

  const errorMessage =
    errorKey === "dictation.failed"
      ? t("dictation.failed", { error: errorDetail || t("common.error") })
      : errorKey
        ? t(errorKey)
        : "";

  return {
    t,
    phase,
    draft,
    setDraft,
    errorMessage,
    inputBlocked: errorKey === "dictation.inputBlocked",
    copyDraft,
    recovered,
    inputRef,
    panelRef,
    cancel,
    cancelReview,
    discard,
    retry,
    stopAndTranscribe,
    submitText,
    voice,
  };
}