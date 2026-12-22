export interface NoiseReductionOptions {
  sampleRate?: number;
  /** How much of the estimated noise spectrum is subtracted (higher removes more). */
  oversubtraction?: number;
  /** Minimum gain left for a frequency bin (0 cuts it completely, 1 leaves it untouched). */
  floor?: number;
  /** Fraction of the quietest frames used to estimate the background noise. */
  noiseFraction?: number;
}

const FFT_SIZE = 512;
const HOP_SIZE = FFT_SIZE / 2;

function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const size = re.length;
  let j = 0;
  for (let i = 1; i < size; i += 1) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let len = 2; len <= size; len <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let start = 0; start < size; start += len) {
      let cr = 1;
      let ci = 0;
      for (let offset = 0; offset < len / 2; offset += 1) {
        const a = start + offset;
        const b = a + len / 2;
        const tr = re[b]! * cr - im[b]! * ci;
        const ti = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
        const nextCr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nextCr;
      }
    }
  }
  if (inverse) {
    for (let index = 0; index < size; index += 1) {
      re[index] = re[index]! / size;
      im[index] = im[index]! / size;
    }
  }
}

function hannWindow(): Float64Array {
  const window = new Float64Array(FFT_SIZE);
  for (let index = 0; index < FFT_SIZE; index += 1) {
    window[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / FFT_SIZE);
  }
  return window;
}

/**
 * Reduces steady background noise with a spectral gate: it estimates the noise spectrum from
 * the quietest frames of the clip and attenuates each frequency bin by how much it exceeds it.
 * Speech bins stay almost untouched; noise-only bins fall toward `floor`.
 */
export function reduceNoise(
  samples: Int16Array,
  options: NoiseReductionOptions = {},
): Int16Array {
  const oversubtraction = options.oversubtraction ?? 1.6;
  const floor = Math.max(0, Math.min(1, options.floor ?? 0.12));
  const noiseFraction = Math.max(0.05, Math.min(0.5, options.noiseFraction ?? 0.15));
  if (samples.length < FFT_SIZE * 2) return samples;
  const frameCount = Math.ceil(samples.length / HOP_SIZE);
  const energies = new Float64Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const start = frame * HOP_SIZE;
    let energy = 0;
    for (let offset = 0; offset < FFT_SIZE; offset += 1) {
      const sample = (samples[start + offset] ?? 0) / 32768;
      energy += sample * sample;
    }
    energies[frame] = energy;
  }
  const order = Array.from({ length: frameCount }, (_, index) => index).sort(
    (a, b) => energies[a]! - energies[b]!,
  );
  const quietFrames = Math.max(1, Math.round(frameCount * noiseFraction));
  const window = hannWindow();
  const noiseMagnitude = new Float64Array(FFT_SIZE / 2 + 1);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  for (let q = 0; q < quietFrames; q += 1) {
    const start = order[q]! * HOP_SIZE;
    for (let offset = 0; offset < FFT_SIZE; offset += 1) {
      re[offset] = ((samples[start + offset] ?? 0) / 32768) * window[offset]!;
      im[offset] = 0;
    }
    fft(re, im, false);
    for (let bin = 0; bin <= FFT_SIZE / 2; bin += 1) {
      noiseMagnitude[bin] = noiseMagnitude[bin]! + Math.hypot(re[bin]!, im[bin]!);
    }
  }
  for (let bin = 0; bin <= FFT_SIZE / 2; bin += 1) {
    noiseMagnitude[bin] = noiseMagnitude[bin]! / quietFrames;
  }
  const output = new Float64Array(samples.length + FFT_SIZE);
  const previousGain = new Float64Array(FFT_SIZE / 2 + 1).fill(1);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const start = frame * HOP_SIZE;
    for (let offset = 0; offset < FFT_SIZE; offset += 1) {
      re[offset] = ((samples[start + offset] ?? 0) / 32768) * window[offset]!;
      im[offset] = 0;
    }
    fft(re, im, false);
    for (let bin = 0; bin <= FFT_SIZE / 2; bin += 1) {
      const magnitude = Math.hypot(re[bin]!, im[bin]!);
      const raw = 1 - (oversubtraction * noiseMagnitude[bin]!) / (magnitude + 1e-9);
      const gain = Math.max(floor, Math.min(1, raw));
      const smoothed = 0.5 * previousGain[bin]! + 0.5 * gain;
      previousGain[bin] = smoothed;
      re[bin] = re[bin]! * smoothed;
      im[bin] = im[bin]! * smoothed;
      if (bin > 0 && bin < FFT_SIZE / 2) {
        re[FFT_SIZE - bin] = re[FFT_SIZE - bin]! * smoothed;
        im[FFT_SIZE - bin] = im[FFT_SIZE - bin]! * smoothed;
      }
    }
    fft(re, im, true);
    for (let offset = 0; offset < FFT_SIZE; offset += 1) {
      output[start + offset] = output[start + offset]! + re[offset]!;
    }
  }
  const out = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.max(-1, Math.min(1, output[index]!));
    out[index] = Math.round(value * 32768);
  }
  return out;
}
