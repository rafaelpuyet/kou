// Splits long audio before transcription so every request stays under provider size limits
// (OpenAI-compatible providers cap the free tier at 25 MB per upload; never assume the 100 MB dev tier)
// and long recordings are processed like short ones. WAV 16-bit PCM is sliced byte for byte
// without decoding; other locally decodable containers are decoded and re-encoded as WAV
// chunks. Every cut falls in the middle of the quietest real pause (at least 200 ms) found
// in the last 30 seconds of each chunk.
export const MAX_AUDIO_CHUNK_SECONDS = 300;
/** 20 MiB keeps the multipart request under the 25 MB free-tier cap with room for framing. */
export const MAX_AUDIO_CHUNK_BYTES = 20 * 1024 * 1024;
const CHUNK_SAMPLE_RATE = 16_000;
const CUT_SEARCH_SECONDS = 30;
const CUT_PAUSE_SECONDS = 0.2;
const CUT_STEP_SECONDS = 0.01;
const WAV_HEADER_BYTES = 44;

export interface AudioChunk {
  bytes: Uint8Array;
  filename: string;
}

export interface ChunkLimits {
  maxSeconds?: number;
  maxBytes?: number;
}

export type AudioDecoder = (bytes: Uint8Array) => Promise<Float32Array>;

interface WavInfo {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataOffset: number;
  dataBytes: number;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let index = 0; index < length; index += 1) {
    out += String.fromCharCode(bytes[offset + index] ?? 0);
  }
  return out;
}

function parseWav(bytes: Uint8Array): WavInfo | undefined {
  if (bytes.byteLength < WAV_HEADER_BYTES) return undefined;
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE") return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let format: Omit<WavInfo, "dataOffset" | "dataBytes"> | undefined;
  let dataOffset = -1;
  let dataBytes = 0;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = ascii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const payload = offset + 8;
    if (id === "fmt " && size >= 16 && payload + 16 <= bytes.byteLength) {
      format = {
        audioFormat: view.getUint16(payload, true),
        channels: view.getUint16(payload + 2, true),
        sampleRate: view.getUint32(payload + 4, true),
        byteRate: view.getUint32(payload + 8, true),
        blockAlign: view.getUint16(payload + 12, true),
        bitsPerSample: view.getUint16(payload + 14, true),
      };
    } else if (id === "data") {
      dataOffset = payload;
      dataBytes = Math.min(size, bytes.byteLength - payload);
    }
    const next = payload + size + (size % 2);
    if (next <= offset) break;
    offset = next;
  }
  if (format === undefined || dataOffset < 0 || format.channels === 0) return undefined;
  return { ...format, dataOffset, dataBytes };
}

function wavName(filename: string): string {
  const trimmed = filename.trim() || "audio.wav";
  if (/\.wav$/i.test(trimmed)) return trimmed;
  const base = trimmed.replace(/\.[^./\\]+$/, "");
  return `${base || "audio"}.wav`;
}

export async function splitAudioForTranscription(
  audio: Uint8Array,
  filename: string,
  limits: ChunkLimits = {},
  decode?: AudioDecoder,
): Promise<AudioChunk[]> {
  const maxSeconds = Math.max(1, limits.maxSeconds ?? MAX_AUDIO_CHUNK_SECONDS);
  const maxBytes = Math.max(1, limits.maxBytes ?? MAX_AUDIO_CHUNK_BYTES);
  const whole: AudioChunk[] = [{ bytes: audio, filename }];
  if (audio.byteLength <= WAV_HEADER_BYTES) return whole;
  const wav = parseWav(audio);
  const pcm16 =
    wav !== undefined &&
    wav.audioFormat === 1 &&
    wav.bitsPerSample === 16 &&
    wav.blockAlign === wav.channels * 2 &&
    wav.sampleRate > 0 &&
    wav.byteRate === wav.sampleRate * wav.blockAlign;
  if (pcm16 && wav !== undefined) {
    const totalFrames = Math.floor(wav.dataBytes / wav.blockAlign);
    const maxFrames = Math.max(
      1,
      Math.min(Math.floor(maxSeconds * wav.sampleRate), Math.floor(maxBytes / wav.blockAlign)),
    );
    if (totalFrames <= maxFrames) return whole;
    return sliceWav16(audio, wav, totalFrames, maxFrames, filename);
  }
  if (audio.byteLength <= maxBytes) return whole;
  if (decode === undefined) return whole;
  let samples: Float32Array;
  try {
    samples = await decode(audio);
  } catch {
    return whole;
  }
  if (samples.length === 0) return whole;
  const maxSamples = Math.max(
    1,
    Math.min(Math.floor(maxSeconds * CHUNK_SAMPLE_RATE), Math.floor(maxBytes / 2)),
  );
  if (samples.length <= maxSamples) {
    return [{ bytes: encodeWav16(samples), filename: wavName(filename) }];
  }
  return splitPcm(samples, maxSamples, wavName(filename));
}

function sliceWav16(
  audio: Uint8Array,
  wav: WavInfo,
  totalFrames: number,
  maxFrames: number,
  filename: string,
): AudioChunk[] {
  const bytesPerFrame = wav.blockAlign;
  const view = new DataView(
    audio.buffer,
    audio.byteOffset + wav.dataOffset,
    totalFrames * bytesPerFrame,
  );
  const searchFrames = Math.min(
    CUT_SEARCH_SECONDS * wav.sampleRate,
    Math.floor(maxFrames / 4),
  );
  const pauseFrames = Math.max(1, Math.round(CUT_PAUSE_SECONDS * wav.sampleRate));
  const stepFrames = Math.max(1, Math.round(CUT_STEP_SECONDS * wav.sampleRate));
  const chunks: AudioChunk[] = [];
  let start = 0;
  while (totalFrames - start > maxFrames) {
    const limit = start + maxFrames;
    const from = Math.max(start + 1, limit - searchFrames);
    const cut = quietestCutFrames(view, wav, limit, from, pauseFrames, stepFrames);
    chunks.push({ bytes: wavSlice(audio, wav, start, cut), filename });
    start = cut;
  }
  chunks.push({ bytes: wavSlice(audio, wav, start, totalFrames), filename });
  return chunks;
}

function frameEnergy(view: DataView, channels: number, frame: number): number {
  let energy = 0;
  const base = frame * channels;
  for (let channel = 0; channel < channels; channel += 1) {
    const sample = view.getInt16((base + channel) * 2, true);
    energy += sample * sample;
  }
  return energy;
}

function quietestCutFrames(
  view: DataView,
  wav: WavInfo,
  limit: number,
  from: number,
  pauseFrames: number,
  stepFrames: number,
): number {
  const lastStart = limit - pauseFrames;
  if (lastStart < from) return limit;
  const span = limit - from;
  const energy = new Float64Array(span + 1);
  for (let index = 0; index < span; index += 1) {
    energy[index + 1] = energy[index]! + frameEnergy(view, wav.channels, from + index);
  }
  let best = limit;
  let bestEnergy = Number.POSITIVE_INFINITY;
  for (let start = from; start <= lastStart; start += stepFrames) {
    const windowEnergy = energy[start - from + pauseFrames]! - energy[start - from]!;
    if (windowEnergy < bestEnergy) {
      bestEnergy = windowEnergy;
      best = start + Math.floor(pauseFrames / 2);
    }
  }
  return best;
}

function wavSlice(audio: Uint8Array, wav: WavInfo, startFrame: number, endFrame: number): Uint8Array {
  const dataBytes = (endFrame - startFrame) * wav.blockAlign;
  const out = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(out.buffer);
  const write = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, wav.channels, true);
  view.setUint32(24, wav.sampleRate, true);
  view.setUint32(28, wav.sampleRate * wav.blockAlign, true);
  view.setUint16(32, wav.blockAlign, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, dataBytes, true);
  const source = wav.dataOffset + startFrame * wav.blockAlign;
  out.set(audio.subarray(source, source + dataBytes), WAV_HEADER_BYTES);
  return out;
}

function splitPcm(samples: Float32Array, maxSamples: number, filename: string): AudioChunk[] {
  const rate = CHUNK_SAMPLE_RATE;
  const search = Math.min(CUT_SEARCH_SECONDS * rate, Math.floor(maxSamples / 4));
  const pause = Math.max(1, Math.round(CUT_PAUSE_SECONDS * rate));
  const step = Math.max(1, Math.round(CUT_STEP_SECONDS * rate));
  const chunks: AudioChunk[] = [];
  let start = 0;
  while (samples.length - start > maxSamples) {
    const limit = start + maxSamples;
    const from = Math.max(start + 1, limit - search);
    const cut = quietestCutSamples(samples, limit, from, pause, step);
    chunks.push({ bytes: encodeWav16(samples.subarray(start, cut)), filename });
    start = cut;
  }
  chunks.push({ bytes: encodeWav16(samples.subarray(start)), filename });
  return chunks;
}

function quietestCutSamples(
  samples: Float32Array,
  limit: number,
  from: number,
  pause: number,
  step: number,
): number {
  const lastStart = limit - pause;
  if (lastStart < from) return limit;
  const span = limit - from;
  const energy = new Float64Array(span + 1);
  for (let index = 0; index < span; index += 1) {
    const sample = samples[from + index] ?? 0;
    energy[index + 1] = energy[index]! + sample * sample;
  }
  let best = limit;
  let bestEnergy = Number.POSITIVE_INFINITY;
  for (let start = from; start <= lastStart; start += step) {
    const windowEnergy = energy[start - from + pause]! - energy[start - from]!;
    if (windowEnergy < bestEnergy) {
      bestEnergy = windowEnergy;
      best = start + Math.floor(pause / 2);
    }
  }
  return best;
}

function encodeWav16(samples: Float32Array): Uint8Array {
  const dataBytes = samples.length * 2;
  const out = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(out.buffer);
  const write = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, CHUNK_SAMPLE_RATE, true);
  view.setUint32(28, CHUNK_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(WAV_HEADER_BYTES + index * 2, Math.round(value * 32767), true);
  }
  return out;
}
