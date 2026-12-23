import { useEffect, useState, type RefObject } from "react";
import type { DictationPhase } from "../../../../shared/dictation";
import { DICTATION_SAMPLE_RATE, joinDictationTexts, joinSamples, MIN_DICTATION_SECONDS } from "../helpers";
import { localApi, prepareAudio, sleep, type PendingDictation } from "./widgetHelpers";

const PREVIEW_PAUSE_MS = 600;
/** A computer slower than this would make the person wait for the preview when stopping. */
const PREVIEW_SLOW_MS = 3_000;

/**
 * What the person has said so far. The open stretch of the recording is heard again whole each
 * time, so words correct themselves as context arrives; the final text never comes from here.
 */
export function useLivePreview(
  phase: DictationPhase,
  recordedRef: RefObject<Int16Array[] | null>,
  pendingRef: RefObject<PendingDictation | null>,
  peakRef: RefObject<number>,
): string {
  const [text, setText] = useState("");

  useEffect(() => {
    if (phase === "starting") setText("");
    if (phase !== "recording") return;
    let on = true;
    void (async () => {
      const api = await localApi();
      let heard = 0;
      let slow = 0;
      let pause = PREVIEW_PAUSE_MS;
      while (api) {
        await sleep(pause);
        const parts = recordedRef.current;
        const pending = pendingRef.current;
        if (!on || !parts || !pending) return;
        const samples = joinSamples(parts);
        const closing = pending.next < pending.audio.length;
        if (closing || samples.length === heard || samples.length < MIN_DICTATION_SECONDS * DICTATION_SAMPLE_RATE) continue;
        const [audio, more] = prepareAudio(samples, peakRef.current);
        // Two pieces mean this stretch is about to be closed and transcribed for good.
        if (!audio || more) continue;
        const started = Date.now();
        const response = await api.dictationTranscribe(audio, "preview.wav", true);
        if (!on) return;
        const took = Date.now() - started;
        // The first one may be waiting for the model to load.
        slow = took > PREVIEW_SLOW_MS ? slow + 1 : 0;
        if (slow > 1 || (!response.ok && response.error !== "no speech was recognized")) return;
        pause = Math.max(PREVIEW_PAUSE_MS, took);
        heard = samples.length;
        if (response.ok && recordedRef.current === parts) setText(joinDictationTexts([...pending.texts, response.text]));
      }
    })().catch(() => undefined);
    return () => {
      on = false;
    };
  }, [phase]);

  return phase === "recording" || phase === "transcribing" ? text : "";
}
