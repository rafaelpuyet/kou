/** Loudness readings per second of a decoded recording. */
export const LEVEL_RATE = 20;
const SAMPLE_RATE = 8_000;

/** Loudness of each channel from 0 to 1, relative to its loudest moment, or null when it cannot be decoded. */
export async function audioLevels(blob: Blob): Promise<Float32Array[] | null> {
  if (typeof OfflineAudioContext === "undefined") return null;
  try {
    const audio = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(await blob.arrayBuffer());
    return Array.from({ length: audio.numberOfChannels }, (_, channel) => loudness(audio.getChannelData(channel)));
  } catch {
    return null;
  }
}

function loudness(samples: Float32Array): Float32Array {
  const size = SAMPLE_RATE / LEVEL_RATE;
  const levels = new Float32Array(Math.ceil(samples.length / size));
  for (let index = 0; index < levels.length; index += 1) {
    let sum = 0;
    for (let at = index * size; at < Math.min(samples.length, (index + 1) * size); at += 1) sum += (samples[at] ?? 0) ** 2;
    levels[index] = Math.sqrt(sum / size);
  }
  const loudest = levels.reduce((most, level) => Math.max(most, level), 0);
  return levels.map((level) => level / Math.max(loudest, 0.03));
}

export function levelAt(levels: Float32Array | undefined, seconds: number): number {
  return levels?.[Math.floor(seconds * LEVEL_RATE)] ?? 0;
}
