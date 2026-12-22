import { execFile } from "node:child_process";
import { closeSync, ftruncateSync, mkdirSync, openSync, writeSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { withDb } from "../../session/store.js";
import { decodeWav } from "../../voice/transcribe.js";

const encode = promisify(execFile);
const RATE = 16_000;
const BYTES_PER_MS = RATE * 2 / 1000;
const CALL_ID = /^call-[\da-f-]{36}$/;
const AUDIO_FILE = /^call-[\da-f-]{36}\.(opus|ogg|wav)$/;

function callsDb<T>(dataDir: string, fn: Parameters<typeof withDb<T>>[1]): T {
  return withDb(dataDir, (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, started_at INTEGER NOT NULL,
      ended_at INTEGER, duration_ms INTEGER, path TEXT, initiator TEXT NOT NULL
    )`);
    return fn(db);
  });
}

export function startCallRecord(dataDir: string, id: string, at: number, initiator: string): void {
  callsDb(dataDir, (db) => db.prepare(
    "INSERT OR IGNORE INTO calls (id, session_id, started_at, initiator) VALUES (?, ?, ?, ?)",
  ).run(id, id, at, initiator));
}

export function endCallRecord(dataDir: string, id: string, at: number, durationMs: number, path: string | null): void {
  callsDb(dataDir, (db) => db.prepare(
    "UPDATE calls SET ended_at = ?, duration_ms = ?, path = ? WHERE id = ?",
  ).run(at, durationMs, path, id));
}

export function callAudioPath(dataDir: string, id: string): string | undefined {
  if (!CALL_ID.test(id)) return undefined;
  const row = callsDb(dataDir, (db) => db.prepare(
    "SELECT path FROM calls WHERE id = ? AND ended_at IS NOT NULL",
  ).get(id));
  const stored = row?.["path"];
  if (typeof stored !== "string") return undefined;
  const name = basename(stored);
  if (!AUDIO_FILE.test(name)) return undefined;
  return join(dataDir, "calls", name);
}

export function incompleteCalls(dataDir: string): Array<{ id: string; startedAt: number; initiator: string }> {
  return callsDb(dataDir, (db) => db.prepare(
    "SELECT id, started_at AS startedAt, initiator FROM calls WHERE ended_at IS NULL ORDER BY started_at",
  ).all()) as Array<{ id: string; startedAt: number; initiator: string }>;
}

function pcm16(samples: Float32Array): Buffer {
  const pcm = Buffer.alloc(samples.length * 2);
  for (const [index, sample] of samples.entries()) {
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32767), index * 2);
  }
  return pcm;
}

/** Interleaves the two PCM tracks into a stereo WAV: fallback when ffmpeg is not installed. */
async function writeStereoWav(micPath: string, voicePath: string, outputPath: string, pcmBytes: number): Promise<void> {
  const frames = Math.floor(pcmBytes / 2);
  const dataBytes = frames * 4;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  const [mic, voice, out] = await Promise.all([
    open(micPath, "r"),
    open(voicePath, "r"),
    open(outputPath, "w"),
  ]);
  try {
    await out.write(header);
    const chunkBytes = 64 * 1024;
    const micBuf = Buffer.alloc(chunkBytes);
    const voiceBuf = Buffer.alloc(chunkBytes);
    let offset = 0;
    while (offset < dataBytes) {
      const chunk = Math.min(chunkBytes, dataBytes - offset);
      const [m, v] = await Promise.all([
        mic.read(micBuf, 0, chunk, offset),
        voice.read(voiceBuf, 0, chunk, offset),
      ]);
      if (m.bytesRead < chunk) micBuf.fill(0, m.bytesRead, chunk);
      if (v.bytesRead < chunk) voiceBuf.fill(0, v.bytesRead, chunk);
      const framesInChunk = Math.floor(chunk / 2);
      const outBuf = Buffer.alloc(framesInChunk * 4);
      for (let i = 0; i < framesInChunk; i += 1) {
        micBuf.copy(outBuf, i * 4, i * 2, i * 2 + 2);
        voiceBuf.copy(outBuf, i * 4 + 2, i * 2, i * 2 + 2);
      }
      await out.write(outBuf);
      offset += chunk;
    }
  } finally {
    await Promise.all([mic.close(), voice.close(), out.close()]);
  }
}

export function recordCall(dataDir: string, id: string, startedAt: number, initiator: string) {
  startCallRecord(dataDir, id, startedAt, initiator);
  const dir = join(dataDir, "calls");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const micPath = join(dir, `${id}.mic.pcm`);
  const voicePath = join(dir, `${id}.voice.pcm`);
  const audioPath = join(dir, `${id}.opus`);
  const wavPath = join(dir, `${id}.wav`);
  const mic = openSync(micPath, "wx", 0o600);
  let voice: number;
  try {
    voice = openSync(voicePath, "wx", 0o600);
  } catch (err) {
    closeSync(mic);
    throw err;
  }
  const posAt = (at: number): number => Math.max(0, at - startedAt) * BYTES_PER_MS;
  let micPosition = 0;
  let voicePosition = 0;
  return {
    mic(pcm: Buffer, at: number) {
      const length = pcm.length - pcm.length % 2;
      const position = Math.max(micPosition, posAt(at) - length);
      micPosition = position + writeSync(mic, pcm, 0, length, position);
    },
    voice(wav: Uint8Array, at: number) {
      const samples = pcm16(decodeWav(wav));
      const position = Math.max(voicePosition, posAt(at));
      voicePosition = position + writeSync(voice, samples, 0, samples.length, position);
    },
    interrupt(at: number) {
      if (voicePosition <= posAt(at)) return;
      voicePosition = posAt(at);
      ftruncateSync(voice, voicePosition);
    },
    async finish(at: number, complete = true): Promise<void> {
      const length = Math.max(BYTES_PER_MS, micPosition, posAt(at));
      try {
        ftruncateSync(mic, length);
        ftruncateSync(voice, length);
      } finally {
        closeSync(mic);
        closeSync(voice);
      }
      const output = `${audioPath}.part`;
      const track = (path: string): string[] => ["-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", path];
      let stored: string | null = null;
      try {
        await encode("ffmpeg", ["-nostdin", "-loglevel", "error", ...track(micPath), ...track(voicePath),
          "-filter_complex", "amerge=inputs=2", "-c:a", "libopus", "-f", "ogg", output]);
        await rename(output, audioPath);
        stored = audioPath;
      } catch {
        await rm(output, { force: true });
        try {
          await writeStereoWav(micPath, voicePath, wavPath, length);
          stored = wavPath;
        } catch (wavErr) {
          await rm(wavPath, { force: true });
          endCallRecord(dataDir, id, at, Math.round(length / BYTES_PER_MS), null);
          await Promise.all([rm(micPath, { force: true }), rm(voicePath, { force: true })]);
          throw wavErr;
        }
      }
      endCallRecord(dataDir, id, at, Math.round(length / BYTES_PER_MS), complete ? stored : null);
      await Promise.all([rm(micPath, { force: true }), rm(voicePath, { force: true })]);
    },
  };
}
