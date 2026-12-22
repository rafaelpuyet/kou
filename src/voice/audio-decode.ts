import decodeWavFile from "@audio/decode-wav";

const STT_SAMPLE_RATE = 16_000;

function ascii(view: DataView, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(view.getUint8(offset + i));
  return out;
}

function resample(samples: Float32Array, from: number, to: number): Float32Array {
  const length = Math.max(1, Math.round((samples.length * to) / from));
  const out = new Float32Array(length);
  const step = (samples.length - 1) / Math.max(1, length - 1);
  for (let i = 0; i < length; i += 1) {
    const pos = i * step;
    const lo = Math.floor(pos);
    const hi = Math.min(samples.length - 1, lo + 1);
    const a = samples[lo] ?? 0;
    const b = samples[hi] ?? 0;
    out[i] = a + (b - a) * (pos - lo);
  }
  return out;
}

export function decodeWav(bytes: Uint8Array): Float32Array {
  const { channelData, sampleRate } = decodeWavFile(bytes);
  return toSttSamples({ channelData, sampleRate });
}

export type AudioContainer = "wav" | "ogg" | "mp3" | "mp4" | "aac";

const CONTAINER_LABELS: Record<AudioContainer, string> = {
  wav: "WAV (RIFF)",
  ogg: "Ogg/Opus",
  mp3: "MP3",
  mp4: "M4A/MP4 (AAC)",
  aac: "AAC (ADTS)",
};

/** Sniffs the container from leading bytes; MP4/AAC recognised only to name the refusal. */
export function detectContainer(bytes: Uint8Array): AudioContainer | undefined {
  if (bytes.byteLength < 4) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength >= 12 && ascii(view, 0, 4) === "RIFF" && ascii(view, 8, 4) === "WAVE") {
    return "wav";
  }
  if (ascii(view, 0, 4) === "OggS") return "ogg";
  if (ascii(view, 0, 3) === "ID3") return "mp3";

  if (bytes.byteLength >= 8 && ascii(view, 4, 4) === "ftyp") return "mp4";
  if ((bytes[0] ?? 0) === 0xff) {
    const second = bytes[1] ?? 0;

    if ((second & 0xf6) === 0xf0) return "aac";

    if ((second & 0xe0) === 0xe0) return "mp3";
  }
  return undefined;
}

export interface PcmAudio {
  channelData: Float32Array[];
  sampleRate: number;
}

export type ContainerDecoder = (bytes: Uint8Array) => Promise<PcmAudio>;

export interface AudioDecoderSeams {
  ogg?: ContainerDecoder;
  mp3?: ContainerDecoder;
  mp4?: ContainerDecoder;
  aac?: ContainerDecoder;
}

function toSttSamples(pcm: PcmAudio): Float32Array {
  const channels = pcm.channelData.filter((channel) => channel.length > 0);
  if (channels.length === 0) return new Float32Array(0);
  let mono: Float32Array;
  if (channels.length === 1) {
    mono = channels[0]!;
  } else {
    const frames = Math.min(...channels.map((channel) => channel.length));
    mono = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) {
      let sum = 0;
      for (const channel of channels) sum += channel[i] ?? 0;
      mono[i] = sum / channels.length;
    }
  }
  return pcm.sampleRate === STT_SAMPLE_RATE
    ? mono
    : resample(mono, pcm.sampleRate, STT_SAMPLE_RATE);
}

// Dynamic import: WAV/MP3 turns never compile this WASM module.
async function decodeOggOpus(bytes: Uint8Array): Promise<PcmAudio> {
  const { OggOpusDecoder } = await import("ogg-opus-decoder");
  const decoder = new OggOpusDecoder();
  await decoder.ready;
  try {
    const decoded = await decoder.decodeFile(bytes);
    return { channelData: decoded.channelData, sampleRate: decoded.sampleRate };
  } finally {
    decoder.free();
  }
}

async function decodeMpeg(bytes: Uint8Array): Promise<PcmAudio> {
  const { MPEGDecoder } = await import("mpg123-decoder");
  const decoder = new MPEGDecoder();
  await decoder.ready;
  try {
    const decoded = decoder.decode(bytes);
    return { channelData: decoded.channelData, sampleRate: decoded.sampleRate };
  } finally {
    decoder.free();
  }
}

/** Only used to split an oversized M4A/AAC into WAV chunks; raw M4A still needs a remote STT. */
export async function decodeAacFile(bytes: Uint8Array): Promise<PcmAudio> {
  const { default: decodeAac } = await import("aac-decode");
  const decoded = await decodeAac(bytes);
  return { channelData: decoded.channelData, sampleRate: decoded.sampleRate };
}

const BUILTIN_DECODERS: Record<"ogg" | "mp3", ContainerDecoder> = {
  ogg: decodeOggOpus,
  mp3: decodeMpeg,
};

function localDecodeRefusal(container: AudioContainer | undefined): Error {
  const label =
    container === undefined ? "an unrecognised container" : `${CONTAINER_LABELS[container]} audio`;
  return new Error(
    `local STT does not decode ${label}: only WAV, Ogg/Opus and MP3 are decoded locally; use an OpenAI-compatible STT provider for other formats`,
  );
}

export async function decodeAudio(
  bytes: Uint8Array,
  seams: AudioDecoderSeams = {},
): Promise<Float32Array> {
  const container = detectContainer(bytes);
  if (container === "wav") return decodeWav(bytes);
  if (container === "ogg" || container === "mp3" || container === "mp4" || container === "aac") {
    const label = CONTAINER_LABELS[container];
    const decoder =
      seams[container] ??
      (container === "ogg" || container === "mp3" ? BUILTIN_DECODERS[container] : undefined);
    if (decoder === undefined) throw localDecodeRefusal(container);
    let pcm: PcmAudio;
    try {
      pcm = await decoder(bytes);
    } catch (err) {
      throw new Error(
        `local STT could not decode the ${label} audio: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const samples = toSttSamples(pcm);
    if (samples.length === 0) throw new Error(`local STT decoded no audio from the ${label} file`);
    return samples;
  }
  throw localDecodeRefusal(container);
}

