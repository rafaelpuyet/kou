import { useCallback, useEffect, useRef, useState } from "react";
import {
  requestMicrophonePermission,
  VoiceRecorder,
  type RecorderOptions,
  type RecordingResult,
} from "../../lib/voice";

export interface VoiceRecording {
  recording: boolean;
  paused: boolean;
  seconds: number;
  levels: number[];
  start: () => Promise<boolean>;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
  stop: () => Promise<RecordingResult | null>;
}

export const LEVEL_COUNT = 150;

export function useVoiceRecording(
  options: {
    withLevels?: boolean;
    onPcm?: (samples: Int16Array) => void;
    recorderOptions?: RecorderOptions;
  } = {},
): VoiceRecording {
  const withLevels = options.withLevels !== false;
  const onPcmRef = useRef(options.onPcm);
  onPcmRef.current = options.onPcm;
  const recorderOptionsRef = useRef(options.recorderOptions);
  recorderOptionsRef.current = options.recorderOptions;
  const recorderRef = useRef<VoiceRecorder | null>(null);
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

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (timerRef.current) clearInterval(timerRef.current);
      recorderRef.current?.cancel();
      recorderRef.current = null;
    };
  }, []);

  const start = useCallback(async () => {
    if (recorderRef.current || startingRef.current) return false;
    startingRef.current = true;
    try {
      const allowed = await requestMicrophonePermission();
      if (!allowed) return false;
      const recorder = new VoiceRecorder(recorderOptionsRef.current);
      try {
        await recorder.start(
          withLevels
            ? (level) => {
                setLevels((previous) => [
                  ...previous.slice(-(LEVEL_COUNT - 1)),
                  Math.max(0, Math.min(1, level)),
                ]);
              }
            : undefined,
          (samples) => onPcmRef.current?.(samples),
        );
      } catch {
        recorder.cancel();
        return false;
      }
      // The microphone was granted, so callers must not report it as denied.
      if (unmountedRef.current) {
        recorder.cancel();
        return true;
      }
      recorderRef.current = recorder;
      setRecording(true);
      setPaused(false);
      setSeconds(0);
      setLevels([]);
      clearTimer();
      timerRef.current = setInterval(() => {
        const current = recorderRef.current;
        if (!current) return;
        const whole = Math.floor(current.seconds);
        setSeconds((previous) => (previous === whole ? previous : whole));
      }, 200);
      return true;
    } finally {
      startingRef.current = false;
    }
  }, [clearTimer, withLevels]);

  const pause = useCallback(() => {
    recorderRef.current?.setPaused(true);
    setPaused(true);
  }, []);

  const resume = useCallback(() => {
    recorderRef.current?.setPaused(false);
    setPaused(false);
  }, []);

  const cancel = useCallback(() => {
    recorderRef.current?.cancel();
    reset();
  }, [reset]);

  const stop = useCallback(async () => {
    const recorder = recorderRef.current;
    if (!recorder) return null;
    // Let go first: leaving the screen meanwhile must not cancel a finished recording.
    reset();
    return recorder.stop();
  }, [reset]);

  return { recording, paused, seconds, levels, start, pause, resume, cancel, stop };
}
