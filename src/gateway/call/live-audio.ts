import type { NonRealTimeVAD } from "@ricky0123/vad-node";
import { loadLocalRuntimeModule } from "../../local-runtime/runtime.js";

/** Call microphone format: 16-bit little-endian PCM, mono, 16 kHz. */
export const SAMPLE_RATE = 16_000;
/** Silero works with 512 samples (32 ms) to respond fast without losing precision. */
export const VAD_FRAME_SAMPLES = 512;
export const SPEECH_THRESHOLD = 0.65;
export const VAD_FRAME_BYTES = VAD_FRAME_SAMPLES * 2;
export const PENDING_MIC_BYTES = SAMPLE_RATE * 2 * 30;

export async function waitForVoicePhase<T>(work: Promise<T>, signal: AbortSignal, ms: number, label: string): Promise<T> {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  let abort!: () => void;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      abort = () => reject(signal.aborted ? signal.reason : new Error(label));
      deadline.addEventListener("abort", abort, { once: true });
    })]);
  } finally {
    deadline.removeEventListener("abort", abort);
  }
}

export type VadModule = typeof import("@ricky0123/vad-node");

/** Load ONNX on the first call. Each connection needs its own detector state. */
export async function loadVad(): Promise<{ vad: NonRealTimeVAD; Message: VadModule["Message"] }> {
  const { Message, NonRealTimeVAD: vadModule } = await loadLocalRuntimeModule<VadModule>(
    "@ricky0123/vad-node",
  );
  return {
    Message,
    vad: await vadModule.new({
      frameSamples: VAD_FRAME_SAMPLES,
      positiveSpeechThreshold: SPEECH_THRESHOLD,
      negativeSpeechThreshold: 0.45,
      redemptionFrames: 25, // 800 ms of silence
      preSpeechPadFrames: 20, // preserve 640 ms before detection
      minSpeechFrames: 3,
    }),
  };
}

export function pcmToFloat32(pcm: Buffer): Float32Array {
  const samples = Math.floor(pcm.length / 2);
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i += 1) out[i] = pcm.readInt16LE(i * 2) / 32768;
  return out;
}

export function floatToPcm16(audio: Float32Array): Buffer {
  const out = Buffer.alloc(audio.length * 2);
  for (let i = 0; i < audio.length; i += 1) {
    const value = Math.max(-1, Math.min(1, audio[i] ?? 0));
    out.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return out;
}

export function wav(pcm: Buffer): Uint8Array {
  const out = Buffer.alloc(44 + pcm.length);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + pcm.length, 4);
  out.write("WAVE", 8);
  out.write("fmt ", 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(SAMPLE_RATE, 24);
  out.writeUInt32LE(SAMPLE_RATE * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(pcm.length, 40);
  pcm.copy(out, 44);
  return out;
}

/** Adds what was just said to what the agent has not heard yet, in clips of at most 30 s. */
export function addClip(clips: Buffer[], pcm: Buffer): Buffer[] {
  if (pcm.length < SAMPLE_RATE * 2 * 0.25) return clips;
  const last = clips.at(-1);
  return last && last.length + pcm.length <= PENDING_MIC_BYTES
    ? [...clips.slice(0, -1), Buffer.concat([last, pcm])] : [...clips, pcm];
}

export async function transcribeClips(
  clips: Buffer[],
  transcribe: (audio: Uint8Array, name: string) => Promise<string | null>,
): Promise<string | null> {
  const texts: string[] = [];
  for (const pcm of clips) texts.push((await transcribe(wav(pcm), `live-${Date.now()}.wav`))?.trim() ?? "");
  return texts.filter((text) => text !== "").join(" ") || null;
}
