import { VOICE_SAMPLE_RATE } from "../voice";

interface BiquadCoefficients {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function applyBiquad(samples: Int16Array, coeffs: BiquadCoefficients): Int16Array {
  const out = new Int16Array(samples.length);
  let s1 = 0;
  let s2 = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const x = (samples[index] ?? 0) / 32768;
    const y = coeffs.b0 * x + s1;
    s1 = coeffs.b1 * x - coeffs.a1 * y + s2;
    s2 = coeffs.b2 * x - coeffs.a2 * y;
    const clamped = Math.max(-1, Math.min(1, y));
    out[index] = Math.round(clamped * 32768);
  }
  return out;
}

function highPassCoefficients(freqHz: number, rate: number, q = Math.SQRT1_2): BiquadCoefficients {
  const w0 = (2 * Math.PI * Math.min(freqHz, rate * 0.45)) / rate;
  const alpha = Math.sin(w0) / (2 * q);
  const cos = Math.cos(w0);
  const a0 = 1 + alpha;
  return {
    b0: ((1 + cos) / 2) / a0,
    b1: -(1 + cos) / a0,
    b2: ((1 + cos) / 2) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

function lowPassCoefficients(freqHz: number, rate: number, q = Math.SQRT1_2): BiquadCoefficients {
  const w0 = (2 * Math.PI * Math.min(freqHz, rate * 0.45)) / rate;
  const alpha = Math.sin(w0) / (2 * q);
  const cos = Math.cos(w0);
  const a0 = 1 + alpha;
  return {
    b0: ((1 - cos) / 2) / a0,
    b1: (1 - cos) / a0,
    b2: ((1 - cos) / 2) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

function notchCoefficients(freqHz: number, rate: number, q = 8): BiquadCoefficients {
  const w0 = (2 * Math.PI * Math.min(freqHz, rate * 0.45)) / rate;
  const alpha = Math.sin(w0) / (2 * q);
  const cos = Math.cos(w0);
  const a0 = 1 + alpha;
  return {
    b0: 1 / a0,
    b1: (-2 * cos) / a0,
    b2: 1 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

export function highPassFilter(
  samples: Int16Array,
  cutoffHz: number,
  sampleRate = VOICE_SAMPLE_RATE,
): Int16Array {
  return applyBiquad(samples, highPassCoefficients(cutoffHz, sampleRate));
}

export function lowPassFilter(
  samples: Int16Array,
  cutoffHz: number,
  sampleRate = VOICE_SAMPLE_RATE,
): Int16Array {
  return applyBiquad(samples, lowPassCoefficients(cutoffHz, sampleRate));
}

/** Removes mains hum fundamentals (50 and 60 Hz) with narrow notches below the speech band. */
export function removeHum(samples: Int16Array, sampleRate = VOICE_SAMPLE_RATE): Int16Array {
  return applyBiquad(
    applyBiquad(samples, notchCoefficients(50, sampleRate)),
    notchCoefficients(60, sampleRate),
  );
}
