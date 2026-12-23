import type { InstanceRecord, InstancesState } from "../../../shared/types";

export const DICTATION_SAMPLE_RATE = 16_000;
/** Shorter recordings are too short for the model and make it invent words. */
export const MIN_DICTATION_SECONDS = 1;
/** llama-server takes a single media chunk of up to 35 s; keep a small safety margin. */
export const FINAL_CHUNK_MAX_SECONDS = 34;
/** Avoid a final chunk under 4 s, where context and language detection are weaker. */
const FINAL_CHUNK_MIN_TAIL_SECONDS = 4;
/** Enough audio to close one chunk for good and still leave the next one a full tail. */
export const STREAM_CHUNK_SECONDS = FINAL_CHUNK_MAX_SECONDS + FINAL_CHUNK_MIN_TAIL_SECONDS;
const FINAL_CHUNK_SEARCH_SECONDS = 10;
const FINAL_CHUNK_PAUSE_SECONDS = 0.4;
const FINAL_CUT_PAUSE_SECONDS = 0.2;
const FRAME_SECONDS = 0.02;
const SPEECH_RMS = 0.012;
const NORMALIZE_PEAK = 0.9;
const NORMALIZE_MAX_GAIN = 32;

export function joinSamples(parts: readonly Int16Array[]): Int16Array {
  let length = 0;
  for (const part of parts) length += part.length;
  if (length === 0) return new Int16Array(0);
  if (parts.length === 1) return parts[0]!;
  const out = new Int16Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function peakOf(samples: Int16Array): number {
  let peak = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.abs(samples[index] ?? 0);
    if (value > peak) peak = value;
  }
  return peak;
}

/**
 * Scales quiet audio up so its peak reaches `target` (at most `maxGain` times): a low
 * microphone level degrades transcription. Loud audio is left untouched and nothing clips.
 * `peak` can come from a longer recording, so a silent piece of it is not turned into noise.
 */
export function normalizePeak(
  samples: Int16Array,
  target = NORMALIZE_PEAK,
  maxGain = NORMALIZE_MAX_GAIN,
  peak = peakOf(samples),
): Int16Array {
  if (peak === 0 || peak >= target * 32767) return samples;
  const gain = Math.min(maxGain, (target * 32767) / peak);
  if (gain <= 1) return samples;
  const out = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const scaled = Math.round((samples[index] ?? 0) * gain);
    out[index] = Math.max(-32768, Math.min(32767, scaled));
  }
  return out;
}

/**
 * Joins transcribed pieces with a space. When a piece was cut mid-sentence (the previous one
 * ends with a comma or without closing punctuation), a leading capital is lowered so the
 * joined text reads as a single sentence.
 */
export function joinDictationTexts(parts: readonly string[]): string {
  let out = "";
  for (const raw of parts) {
    const part = raw.trim();
    if (part === "") continue;
    if (out === "") {
      out = part;
      continue;
    }
    const last = out.slice(-1);
    const continues = !/[.!?…"»)\]]/.test(last);
    const startsUpper = /^\p{Lu}/u.test(part);
    const acronym = /^\p{Lu}{2,}/u.test(part);
    const next =
      continues && startsUpper && !acronym ? part[0]!.toLowerCase() + part.slice(1) : part;
    out = `${out} ${next}`;
  }
  return out;
}

export interface SpeechOptions {
  sampleRate?: number;
}

function frameLevels(samples: Int16Array, frame: number): { rms: Float64Array; peak: number } {
  const frames = Math.floor(samples.length / frame);
  const rms = new Float64Array(frames);
  let peak = 0;
  for (let index = 0; index < frames; index += 1) {
    const start = index * frame;
    let sum = 0;
    for (let offset = 0; offset < frame; offset += 1) {
      const value = (samples[start + offset] ?? 0) / 32768;
      sum += value * value;
    }
    const level = Math.sqrt(sum / frame);
    rms[index] = level;
    if (level > peak) peak = level;
  }
  return { rms, peak };
}

/** True when at least one 20 ms frame reaches the speech threshold. */
export function hasSpeech(samples: Int16Array, options: SpeechOptions = {}): boolean {
  const rate = options.sampleRate ?? DICTATION_SAMPLE_RATE;
  const frame = Math.max(1, Math.round(FRAME_SECONDS * rate));
  return frameLevels(samples, frame).peak >= SPEECH_RMS;
}

export interface FinalSplitOptions {
  maxSeconds?: number;
  sampleRate?: number;
}

/**
 * Splits a complete dictation recording into chunks the local model can take in one
 * request (at most 34 s, under llama-server's 35 s single-chunk limit). Cuts fall in the
 * middle of the latest real pause (at least 400 ms of quiet) within the last 10 s of each
 * chunk, or at the quietest 200 ms window when the person did not pause, so no word is
 * split. The cut moves earlier when needed to leave a final chunk of at least 4 s. Longer
 * chunks keep enough context for the model to avoid similar-word mistakes.
 */
export function splitFinalChunks(samples: Int16Array, options: FinalSplitOptions = {}): Int16Array[] {
  const rate = options.sampleRate ?? DICTATION_SAMPLE_RATE;
  const maxSamples = Math.max(1, Math.round((options.maxSeconds ?? FINAL_CHUNK_MAX_SECONDS) * rate));
  if (samples.length === 0) return [];
  if (samples.length <= maxSamples) return [samples];
  const frame = Math.max(1, Math.round(FRAME_SECONDS * rate));
  const { rms, peak } = frameLevels(samples, frame);
  const quiet = Math.max(0.008, peak * 0.12);
  const pauseFrames = Math.max(1, Math.round((FINAL_CHUNK_PAUSE_SECONDS * rate) / frame));
  const searchSamples = Math.round(FINAL_CHUNK_SEARCH_SECONDS * rate);
  const minTailSamples = Math.round(FINAL_CHUNK_MIN_TAIL_SECONDS * rate);
  const chunks: Int16Array[] = [];
  let start = 0;
  while (samples.length - start > maxSamples) {
    const limit = Math.min(start + maxSamples, samples.length - minTailSamples);
    const limitFrame = Math.floor(limit / frame);
    const fromFrame = Math.max(
      Math.floor(start / frame) + 1,
      Math.floor((limit - searchSamples) / frame),
    );
    let cut = -1;
    let runStart = -1;
    for (let index = fromFrame; index <= limitFrame; index += 1) {
      const isQuiet = index < limitFrame && (rms[index] ?? 0) < quiet;
      if (isQuiet) {
        if (runStart < 0) runStart = index;
        continue;
      }
      if (runStart >= 0) {
        const runLength = index - runStart;
        if (runLength >= pauseFrames) {
          const middle = Math.min(limit, Math.round((runStart + runLength / 2) * frame));
          if (middle > start + rate) cut = middle;
        }
        runStart = -1;
      }
    }
    if (cut < 0) {
      const pause = Math.max(1, Math.round(FINAL_CUT_PAUSE_SECONDS * rate));
      const from = Math.max(start + 1, limit - searchSamples);
      const lastStart = limit - pause;
      if (lastStart < from) {
        cut = limit;
      } else {
        const span = lastStart + pause - from;
        const prefix = new Float64Array(span + 1);
        for (let index = 0; index < span; index += 1) {
          const value = (samples[from + index] ?? 0) / 32768;
          prefix[index + 1] = prefix[index]! + value * value;
        }
        const step = Math.max(1, Math.round(0.01 * rate));
        let bestEnergy = Number.POSITIVE_INFINITY;
        cut = limit;
        for (let offset = 0; offset <= lastStart - from; offset += step) {
          const windowEnergy = prefix[offset + pause]! - prefix[offset]!;
          if (windowEnergy < bestEnergy) {
            bestEnergy = windowEnergy;
            cut = from + offset + Math.floor(pause / 2);
          }
        }
      }
    }
    chunks.push(samples.slice(start, cut));
    start = cut;
  }
  chunks.push(samples.slice(start));
  return chunks;
}

/** Prefers the active instance when it is local; otherwise the first local instance. */
export function pickLocalInstance(state: InstancesState): InstanceRecord | null {
  const active = state.instances.find((item) => item.id === state.activeId && item.mode === "local");
  return active ?? state.instances.find((item) => item.mode === "local") ?? null;
}

export function formatDictationTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}
