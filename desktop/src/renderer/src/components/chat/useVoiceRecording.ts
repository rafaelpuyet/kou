import { useCallback, useEffect, useRef, useState } from "react";
import {
  requestMicrophonePermission,
  VoiceRecorder,
  type RecorderOptions,
  type RecordingResult,
} from "../../lib/voice";
import { appendVoiceDraft, clearVoiceDrafts, loadVoiceDraft } from "../../session/voice-drafts";

export interface VoiceRecording {
  recording: boolean;
  paused: boolean;
  seconds: number;
  levels: number[];
  start: () => Promise<boolean>;
  pause: () => void;
  /** False when an interrupted recording could not open the microphone again. */
  resume: () => Promise<boolean>;
  cancel: () => void;
  /** The draft stays until `clearDraft`, so a failed send can be retried with `restore`. */
  stop: () => Promise<RecordingResult | null>;
  clearDraft: () => void;
  restore: () => void;
}

export const LEVEL_COUNT = 150;
/** An interrupted recording shorter than this holds nothing worth keeping. */
const MIN_DRAFT_SECONDS = 1;

export function useVoiceRecording(
  options: {
    withLevels?: boolean;
    onPcm?: (samples: Int16Array) => void;
    recorderOptions?: RecorderOptions;
    /** Keeps the recording on disk under this key while it is made. */
    draftKey?: string;
  } = {},
): VoiceRecording {
  const withLevels = options.withLevels !== false;
  const onPcmRef = useRef(options.onPcm);
  onPcmRef.current = options.onPcm;
  const recorderOptionsRef = useRef(options.recorderOptions);
  recorderOptionsRef.current = options.recorderOptions;
  const { draftKey } = options;
  const draftKeyRef = useRef(draftKey);
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const stoppedRef = useRef<VoiceRecorder | null>(null);
  const loadingRef = useRef<Promise<void>>(Promise.resolve());
  const startingRef = useRef(false);
  const unmountedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [recording, setRecording] = useState(false);
  const [paused, setPaused] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const reset = useCallback(() => {
    clearTimer();
    recorderRef.current = null;
    setRecording(false);
    setPaused(false);
    setSeconds(0);
    setLevels([]);
  }, [clearTimer]);

  const clearDraft = useCallback(() => {
    stoppedRef.current = null;
    if (draftKey) void clearVoiceDrafts(draftKey).catch(() => undefined);
  }, [draftKey]);

  const hold = useCallback((recorder: VoiceRecorder) => {
    recorderRef.current = recorder;
    setSeconds(Math.floor(recorder.seconds));
    setPaused(true);
    setRecording(true);
  }, []);

  useEffect(() => {
    let left = false;
    unmountedRef.current = false;
    draftKeyRef.current = draftKey;
    loadingRef.current = !draftKey ? Promise.resolve() : loadVoiceDraft(draftKey).then((chunks) => {
      if (left || recorderRef.current || chunks.length === 0) return;
      const recorder = new VoiceRecorder(recorderOptionsRef.current);
      recorder.restore(chunks);
      if (recorder.seconds < MIN_DRAFT_SECONDS) clearDraft();
      else hold(recorder);
    }).catch(() => undefined);
    return () => {
      left = true;
      unmountedRef.current = true;
      recorderRef.current?.cancel();
      reset();
    };
  }, [draftKey, clearDraft, hold, reset]);

  const open = useCallback((recorder: VoiceRecorder) => recorder.start(
    withLevels
      ? (level) => {
          setLevels((previous) => [
            ...previous.slice(-(LEVEL_COUNT - 1)),
            Math.max(0, Math.min(1, level)),
          ]);
        }
      : undefined,
    (samples) => {
      if (draftKey) void appendVoiceDraft(draftKey, samples).catch(() => undefined);
      onPcmRef.current?.(samples);
    },
  ), [draftKey, withLevels]);

  const startTimer = useCallback(() => {
    clearTimer();
    timerRef.current = setInterval(() => {
      const current = recorderRef.current;
      if (!current) return;
      const whole = Math.floor(current.seconds);
      setSeconds((previous) => (previous === whole ? previous : whole));
    }, 200);
  }, [clearTimer]);

  const start = useCallback(async () => {
    if (recorderRef.current || startingRef.current) return false;
    startingRef.current = true;
    try {
      await loadingRef.current;
      if (recorderRef.current) return true;
      const allowed = await requestMicrophonePermission();
      if (!allowed) return false;
      const recorder = new VoiceRecorder(recorderOptionsRef.current);
      try {
        clearDraft();
        await open(recorder);
      } catch {
        recorder.cancel();
        return false;
      }
      // The microphone was granted, so callers must not report it as denied.
      if (unmountedRef.current || draftKeyRef.current !== draftKey) {
        recorder.cancel();
        clearDraft();
        return true;
      }
      recorderRef.current = recorder;
      setRecording(true);
      setPaused(false);
      setSeconds(0);
      setLevels([]);
      startTimer();
      return true;
    } finally {
      startingRef.current = false;
    }
  }, [clearDraft, draftKey, open, startTimer]);

  const pause = useCallback(() => {
    recorderRef.current?.setPaused(true);
    setPaused(true);
  }, []);

  const resume = useCallback(async () => {
    const recorder = recorderRef.current;
    if (!recorder || startingRef.current) return true;
    if (!recorder.isOpen) {
      startingRef.current = true;
      try {
        await open(recorder);
      } catch {
        recorder.release();
        return false;
      } finally {
        startingRef.current = false;
      }
      if (recorderRef.current !== recorder) {
        recorder.release();
        return true;
      }
      startTimer();
    }
    recorder.setPaused(false);
    setPaused(false);
    return true;
  }, [open, startTimer]);

  const cancel = useCallback(() => {
    recorderRef.current?.cancel();
    clearDraft();
    reset();
  }, [clearDraft, reset]);

  const stop = useCallback(async () => {
    const recorder = recorderRef.current;
    if (!recorder) return null;
    // Let go first: leaving the screen meanwhile must not cancel a finished recording.
    reset();
    stoppedRef.current = recorder;
    return recorder.stop();
  }, [reset]);

  const restore = useCallback(() => {
    if (stoppedRef.current && !recorderRef.current && !unmountedRef.current) hold(stoppedRef.current);
  }, [hold]);

  return { recording, paused, seconds, levels, start, pause, resume, cancel, stop, clearDraft, restore };
}
