import { VOICE_SAMPLE_RATE } from "../voice";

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
