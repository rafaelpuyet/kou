
export interface RecordingResult {
  bytes: Uint8Array;
  seconds: number;
  mime: string;
  peaks: number[];
}

const WAVEFORM_BARS = 72;

function normalizePeaks(raw: number[]): number[] {
  const max = raw.reduce((highest, value) => Math.max(highest, value), 0);
  if (max <= 0.0001) return raw.map(() => 0.22);
  return raw.map((value) => {
    const scaled = value / max;
    const shaped = 0.18 + 0.82 * Math.sqrt(scaled);
    return Math.round(Math.min(1, Math.max(0.16, shaped)) * 100) / 100;
  });
}

export function peaksFromFloat(samples: Float32Array, count = WAVEFORM_BARS): number[] {
  const buckets = Math.max(1, count);
  const size = Math.max(1, Math.floor(samples.length / buckets));
  const raw: number[] = [];
  for (let bucket = 0; bucket < buckets; bucket += 1) {
    const start = bucket * size;
    const end = Math.min(samples.length, start + size);
    let sum = 0;
    let peak = 0;
    for (let index = start; index < end; index += 1) {
      const value = samples[index] ?? 0;
      sum += value * value;
      const magnitude = Math.abs(value);
      if (magnitude > peak) peak = magnitude;
    }
    const rms = end > start ? Math.sqrt(sum / (end - start)) : 0;
    raw.push(rms * 0.7 + peak * 0.3);
  }
  return normalizePeaks(raw);
}

export function peaksFromPcm(pcm: Int16Array, count = WAVEFORM_BARS): number[] {
  const buckets = Math.max(1, count);
  const size = Math.max(1, Math.floor(pcm.length / buckets));
  const raw: number[] = [];
  for (let bucket = 0; bucket < buckets; bucket += 1) {
    const start = bucket * size;
    const end = Math.min(pcm.length, start + size);
    let sum = 0;
    let peak = 0;
    for (let index = start; index < end; index += 1) {
      const value = (pcm[index] ?? 0) / 32768;
      sum += value * value;
      const magnitude = Math.abs(value);
      if (magnitude > peak) peak = magnitude;
    }
    const rms = end > start ? Math.sqrt(sum / (end - start)) : 0;
    raw.push(rms * 0.7 + peak * 0.3);
  }
  return normalizePeaks(raw);
}

/** Decodes any audio URL the engine can read and returns normalized waveform bars. */
export async function decodeAudioPeaks(
  url: string,
  count = WAVEFORM_BARS,
): Promise<number[] | null> {
  if (typeof fetch === "undefined" || typeof AudioContext === "undefined") return null;
  let context: AudioContext | null = null;
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const bytes = await response.arrayBuffer();
    context = new AudioContext();
    const decoded = await context.decodeAudioData(bytes);
    if (decoded.numberOfChannels < 1 || decoded.length === 0) return null;
    return peaksFromFloat(decoded.getChannelData(0), count);
  } catch {
    return null;
  } finally {
    if (context) void context.close().catch(() => undefined);
  }
}
