import { useEffect, useState, type RefObject } from "react";
import type { DictationPhase } from "../../../../shared/dictation";
import { DICTATION_SAMPLE_RATE, joinDictationTexts, joinSamples, MIN_DICTATION_SECONDS, splitFinalChunks } from "../helpers";
import { localApi, prepareAudio, sleep, type PendingDictation } from "./widgetHelpers";

const PREVIEW_PAUSE_MS = 600;
const PREVIEW_MAX_PAUSE_MS = 5_000;
/** Older words settle in pieces of this length, so a long stretch costs the same as a short one. */
const PREVIEW_PIECE_SECONDS = 20;
const PREVIEW_TAIL_SECONDS = 4;
const PREVIEW_REFUSED = "live preview needs the local model";

/**
 * What the person has said so far. The latest seconds are heard again each time, so
 * words correct themselves as context arrives; the final text never comes from here.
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
    // The model takes one request at a time: a preview nobody will see must not delay the final text.
    const stop = new AbortController();
    void (async () => {
      const api = await localApi();
      let stretch: Int16Array[] | null = null;
      let settled: string[] = [];
      let from = 0;
      let heard = 0;
      let pause = PREVIEW_PAUSE_MS;
      while (api) {
        await sleep(pause);
        const parts = recordedRef.current;
        const pending = pendingRef.current;
        if (!on || !parts || !pending) return;
        if (parts !== stretch) {
          stretch = parts;
          settled = [];
          from = 0;
          heard = 0;
        }
        const open = joinSamples(parts).subarray(from);
        const closing = pending.next < pending.audio.length;
        if (closing || open.length === heard || open.length < MIN_DICTATION_SECONDS * DICTATION_SAMPLE_RATE) continue;
        const settles = open.length > (PREVIEW_PIECE_SECONDS + PREVIEW_TAIL_SECONDS) * DICTATION_SAMPLE_RATE;
        const piece = settles ? splitFinalChunks(open, { maxSeconds: PREVIEW_PIECE_SECONDS })[0]! : open;
        const audio = prepareAudio(piece, peakRef.current, 0)[0];
        let said = "";
        if (audio) {
          const started = Date.now();
          const response = await api.dictationPreview(audio, stop.signal).catch(() => null);
          if (!on) return;
          if (response?.ok) said = response.text;
          else if (response?.error === PREVIEW_REFUSED) return;
          else if (response?.error !== "no speech was recognized") {
            pause = Math.min(pause * 2, PREVIEW_MAX_PAUSE_MS);
            continue;
          }
          pause = Math.min(Math.max(PREVIEW_PAUSE_MS, Date.now() - started), PREVIEW_MAX_PAUSE_MS);
        }
        if (recordedRef.current !== stretch) continue;
        if (settles) {
          settled.push(said);
          from += piece.length;
          heard = 0;
          continue;
        }
        heard = open.length;
        if (said !== "") setText(joinDictationTexts([...pending.texts, ...settled, said]));
      }
    })().catch(() => undefined);
    return () => {
      on = false;
      stop.abort();
    };
  }, [phase]);

  return phase === "recording" || phase === "transcribing" ? text : "";
}
