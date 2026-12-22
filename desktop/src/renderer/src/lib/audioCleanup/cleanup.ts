import { highPassFilter, lowPassFilter, removeHum } from "./filters";
import { normalizePeak } from "../../dictation/helpers";
import { VOICE_SAMPLE_RATE } from "../voice";
import { compressSpeech, trimSilence } from "./dynamics";
import { reduceNoise } from "./dsp";

export type NoiseStrength = "soft" | "medium" | "strong" | "cut";

export const NOISE_PRESETS: Record<NoiseStrength, { oversubtraction: number; floor: number }> = {
  soft: { oversubtraction: 1.2, floor: 0.25 },
  medium: { oversubtraction: 1.6, floor: 0.12 },
  strong: { oversubtraction: 2.4, floor: 0.04 },
  cut: { oversubtraction: 3, floor: 0 },
};

export interface AdvancedCleanupOptions {
  sampleRate?: number;
  trim?: boolean;
  /** High-pass cutoff in Hz; `null` or 0 disables it. */
  highPassHz?: number | null;
  humNotch?: boolean;
  /** Low-pass cutoff in Hz; `null` or 0 disables it. */
  lowPassHz?: number | null;
  reduceNoise?: boolean;
  noiseStrength?: NoiseStrength;
  compress?: boolean;
  normalize?: boolean;
  /** Peak level to reach when normalizing quiet audio, 0–1 (default 0.9). */
  normalizeTarget?: number;
}

/** Best-practice defaults from audio-cleanup guides for speech recognition. */
export const ADVANCED_CLEANUP_DEFAULTS: Required<
  Pick<
    AdvancedCleanupOptions,
    | "trim"
    | "highPassHz"
    | "humNotch"
    | "lowPassHz"
    | "reduceNoise"
    | "noiseStrength"
    | "compress"
    | "normalize"
    | "normalizeTarget"
  >
> = {
  trim: true,
  highPassHz: 80,
  humNotch: true,
  lowPassHz: 7000,
  reduceNoise: true,
  noiseStrength: "medium",
  compress: true,
  normalize: true,
  normalizeTarget: 0.9,
};

/**
 * Full speech cleanup chain: trim silences → high-pass → 50/60 Hz hum notches → low-pass →
 * spectral noise reduction → gentle compression → peak normalization. Noise reduction runs
 * before gain so it does not amplify the background floor.
 */
export function cleanAudio(
  samples: Int16Array,
  options: AdvancedCleanupOptions = {},
): Int16Array {
  const rate = options.sampleRate ?? VOICE_SAMPLE_RATE;
  const trim = options.trim ?? ADVANCED_CLEANUP_DEFAULTS.trim;
  const highPassHz =
    options.highPassHz === undefined ? ADVANCED_CLEANUP_DEFAULTS.highPassHz : options.highPassHz;
  const humNotch = options.humNotch ?? ADVANCED_CLEANUP_DEFAULTS.humNotch;
  const lowPassHz =
    options.lowPassHz === undefined ? ADVANCED_CLEANUP_DEFAULTS.lowPassHz : options.lowPassHz;
  const reduceNoiseEnabled = options.reduceNoise ?? ADVANCED_CLEANUP_DEFAULTS.reduceNoise;
  const noiseStrength = options.noiseStrength ?? ADVANCED_CLEANUP_DEFAULTS.noiseStrength;
  const compress = options.compress ?? ADVANCED_CLEANUP_DEFAULTS.compress;
  const normalize = options.normalize ?? ADVANCED_CLEANUP_DEFAULTS.normalize;
  const normalizeTarget = options.normalizeTarget ?? ADVANCED_CLEANUP_DEFAULTS.normalizeTarget;
  let out = samples;
  if (trim) out = trimSilence(out, { sampleRate: rate });
  if (highPassHz && highPassHz > 0) out = highPassFilter(out, highPassHz, rate);
  if (humNotch) out = removeHum(out, rate);
  if (lowPassHz && lowPassHz > 0) out = lowPassFilter(out, lowPassHz, rate);
  if (reduceNoiseEnabled) {
    const preset = NOISE_PRESETS[noiseStrength];
    out = reduceNoise(out, {
      sampleRate: rate,
      oversubtraction: preset.oversubtraction,
      floor: preset.floor,
    });
  }
  if (compress) out = compressSpeech(out, { sampleRate: rate });
  if (normalize) out = normalizePeak(out, normalizeTarget);
  return out;
}
