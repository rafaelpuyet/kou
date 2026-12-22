import { VOICE_SAMPLE_RATE } from "../voice";

export interface TrimOptions {
  sampleRate?: number;
  paddingSeconds?: number;
}

/** Trims leading and trailing silence, keeping a short padding around speech. */
export function trimSilence(samples: Int16Array, options: TrimOptions = {}): Int16Array {
  const rate = options.sampleRate ?? VOICE_SAMPLE_RATE;
  const frame = Math.max(1, Math.round(0.02 * rate));
  const frames = Math.floor(samples.length / frame);
  if (frames < 2) return samples;
  const rms = new Float64Array(frames);
  let peak = 0;
  for (let index = 0; index < frames; index += 1) {
    let sum = 0;
    for (let offset = 0; offset < frame; offset += 1) {
      const value = (samples[index * frame + offset] ?? 0) / 32768;
      sum += value * value;
    }
    const level = Math.sqrt(sum / frame);
    rms[index] = level;
    if (level > peak) peak = level;
  }
  if (peak <= 0) return samples;
  const threshold = Math.max(0.0015, peak * 0.06);
  let first = -1;
  let last = -1;
  for (let index = 0; index < frames; index += 1) {
    if ((rms[index] ?? 0) >= threshold) {
      if (first < 0) first = index;
      last = index;
    }
  }
  if (first < 0) return samples;
  const padding = Math.round((options.paddingSeconds ?? 0.25) * rate);
  const start = Math.max(0, first * frame - padding);
  const end = Math.min(samples.length, (last + 1) * frame + padding);
  if (start === 0 && end === samples.length) return samples;
  return samples.slice(start, end);
}

export interface CompressionOptions {
  sampleRate?: number;
  threshold?: number;
  ratio?: number;
  attackSeconds?: number;
  releaseSeconds?: number;
}

/** Gentle feed-forward compressor: tames peaks so quiet parts gain level after normalization. */
export function compressSpeech(
  samples: Int16Array,
  options: CompressionOptions = {},
): Int16Array {
  const rate = options.sampleRate ?? VOICE_SAMPLE_RATE;
  const threshold = options.threshold ?? 0.1;
  const ratio = Math.max(1, options.ratio ?? 2.5);
  const attack = Math.exp(-1 / (Math.max(0.0005, options.attackSeconds ?? 0.01) * rate));
  const release = Math.exp(-1 / (Math.max(0.005, options.releaseSeconds ?? 0.15) * rate));
  const out = new Int16Array(samples.length);
  let envelope = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const x = (samples[index] ?? 0) / 32768;
    const level = Math.abs(x);
    envelope =
      level > envelope
        ? attack * envelope + (1 - attack) * level
        : release * envelope + (1 - release) * level;
    let gain = 1;
    if (envelope > threshold) {
      gain = (threshold + (envelope - threshold) / ratio) / envelope;
    }
    const clamped = Math.max(-1, Math.min(1, x * gain));
    out[index] = Math.round(clamped * 32768);
  }
  return out;
}
