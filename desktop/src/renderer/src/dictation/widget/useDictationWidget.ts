import { useCallback, useRef, useState } from "react";
import { useDictationEffects } from "./useDictationEffects";
import { useLivePreview } from "./useLivePreview";
import type { DictationCommand, DictationPhase } from "../../../../shared/dictation";
import { useI18n } from "../../i18n";
import { useVoiceRecording } from "../../components/chat/useVoiceRecording";
import { TimeoutError } from "../../api/client";
import { getBridge } from "../../lib/bridge";
import { DICTATION_SAMPLE_RATE, joinDictationTexts, joinSamples, MIN_DICTATION_SECONDS, peakOf, splitFinalChunks, STREAM_CHUNK_SECONDS } from "../helpers";
import { captureTargetWindow, clearSavedDraft, DICTATION_RECORDER_OPTIONS, focusTargetWindow, insertErrorKey, localApi, prepareAudio, prepareServerModel, releaseServerModel, saveDraft, transcribePieces, type ErrorKey, type PendingDictation } from "./widgetHelpers";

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
  const heldRef = useRef(0);
  const peakRef = useRef(0);
  const earlyRef = useRef<Promise<void> | null>(null);
  const targetWindowRef = useRef<number | null>(null);
  const lastRef = useRef<{ text: string; window: number | null } | null>(null);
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
    const parts = recordedRef.current;
    if (!parts) return;
    parts.push(samples);
    heldRef.current += samples.length;
    peakRef.current = Math.max(peakRef.current, peakOf(samples));
    if (heldRef.current < STREAM_CHUNK_SECONDS * DICTATION_SAMPLE_RATE) return;
    // A finished chunk is transcribed while the person keeps talking, so stopping only waits
    // for the last one. It is as long as the ones cut at the end: context decides the quality.
    const pending = pendingRef.current;
    if (!pending) return;
    const [chunk, ...rest] = splitFinalChunks(joinSamples(parts));
    if (!chunk) return;
    const left = joinSamples(rest);
    recordedRef.current = [left];
    heldRef.current = left.length;
    pending.audio.push(...prepareAudio(chunk, peakRef.current));
    earlyRef.current ??= localApi()
      .then((api) => (api ? transcribePieces(api, pending, () => pendingRef.current === pending) : null))
      .then(() => undefined, () => undefined)
      .finally(() => {
        earlyRef.current = null;
      });
  }, []);

  const voice = useVoiceRecording({
    onPcm: handlePcm,
    recorderOptions: DICTATION_RECORDER_OPTIONS,
  });
  const voiceRef = useRef(voice);
  voiceRef.current = voice;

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
          setErrorKey(insertErrorKey(typed));
          void report("review");
          return;
        }
        // The window can take the text with no field to put it in, so it stays at hand.
        lastRef.current = { text: trimmed, window: targetWindowRef.current };
        pendingRef.current = null;
        targetWindowRef.current = null;
        clearSavedDraft();
        setDraft("");
        void report("done");
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorDetail(err instanceof Error ? err.message : String(err));
        // Without an answer nobody knows how much was written.
        setErrorKey(err instanceof TimeoutError ? "dictation.partial" : "dictation.failed");
        void report("review");
      } finally {
        runningRef.current = false;
      }
    },
    [report],
  );

  const transcribePending = useCallback(async () => {
    const pending = pendingRef.current;
    if (!pending || runningRef.current) return;
    runningRef.current = true;
    let dictated = "";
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
      // Whatever failed while recording is still pending and gets its retries here.
      await earlyRef.current;
      const failure = await transcribePieces(api, pending, () => mountedRef.current);
      if (!mountedRef.current) return;
      if (failure !== null) {
        setErrorDetail(failure);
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
      dictated = joined;
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorDetail(err instanceof Error ? err.message : String(err));
      setErrorKey("dictation.failed");
      void report("failed");
    } finally {
      runningRef.current = false;
    }
    if (dictated === "") return;
    // Kept until it is written, so closing the app halfway does not lose it.
    saveDraft(dictated);
    setDraft(dictated);
    await submitText(dictated);
  }, [report, submitText]);

  const stopAndTranscribe = useCallback(async () => {
    if (phaseRef.current !== "recording") return;
    void report("transcribing");
    const result = await voiceRef.current.stop();
    if (!mountedRef.current) return;
    const parts = recordedRef.current ?? [];
    recordedRef.current = null;
    if (!result) {
      pendingRef.current = null;
      setErrorKey("dictation.failed");
      setErrorDetail("");
      void report("error");
      return;
    }
    // What is left of the recording is transcribed after stopping, in long chunks cut at real pauses:
    // short pieces lack context and make the model confuse similar-sounding words. Quiet audio
    // is normalized before the cleanup chain so the filters do not lose precision on low levels;
    // the chain filters rumble/hum/hiss, reduces steady noise (medium), gently
    // compresses and normalizes the peak again.
    const recorded = joinSamples(parts);
    const pending = pendingRef.current ?? { texts: [], audio: [], next: 0 };
    pendingRef.current = pending;
    if (pending.audio.length > 0 || recorded.length >= MIN_DICTATION_SECONDS * DICTATION_SAMPLE_RATE) {
      pending.audio.push(...prepareAudio(recorded, peakRef.current));
    }
    void transcribePending();
  }, [report, transcribePending]);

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
    // The text goes to the window where the person started, wherever they are when they finish.
    const recording = { texts: [], audio: [], next: 0 };
    void captureTargetWindow().then((window) => {
      if (pendingRef.current === recording) targetWindowRef.current = window;
    });
    // Warm the local STT model while the microphone starts so transcription is fast.
    prepareServerModel();
    recordedRef.current = [];
    heldRef.current = 0;
    peakRef.current = 0;
    pendingRef.current = recording;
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
    pendingRef.current = null;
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
      if (command === "recover") {
        const last = lastRef.current;
        if (!last || pendingRef.current) return;
        pendingRef.current = { texts: [last.text], audio: [], next: 0 };
        targetWindowRef.current = last.window;
        setDraft(last.text);
        void report("review");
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
    [beginRecording, report, retry, stopAndTranscribe],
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

  const live = useLivePreview(phase, recordedRef, pendingRef, peakRef);

  const errorMessage =
    errorKey === "dictation.failed"
      ? t("dictation.failed", { error: errorDetail || t("common.error") })
      : errorKey
        ? t(errorKey)
        : "";

  return {
    t,
    phase,
    live,
    draft,
    setDraft,
    errorMessage,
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