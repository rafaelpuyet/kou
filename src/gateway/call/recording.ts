import { execFile } from "node:child_process";
import { appendFileSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, statSync, truncateSync, writeSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { log } from "../../logger.js";
import { withDb } from "../../session/store.js";
import { decodeWav } from "../../voice/transcribe.js";
import type { CallTurn } from "../push/queue.js";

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
    while (offset < pcmBytes) {
      const chunk = Math.min(chunkBytes, pcmBytes - offset);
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

interface CallFiles {
  mic: string;
  voice: string;
  /** What was said, one line per turn after a header, so a crash does not lose it. */
  turns: string;
}

const filesOf = (dataDir: string, id: string): CallFiles => {
  const base = join(dataDir, "calls", id);
  return { mic: `${base}.mic.pcm`, voice: `${base}.voice.pcm`, turns: `${base}.turns.jsonl` };
};

/** Joins both tracks into one file and returns its path. The tracks stay until `dropTracks`. */
async function encodeTracks(dataDir: string, id: string, length: number): Promise<string> {
  const { mic, voice } = filesOf(dataDir, id);
  const audioPath = join(dataDir, "calls", `${id}.opus`);
  const output = `${audioPath}.part`;
  const track = (path: string): string[] => ["-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", path];
  try {
    await encode("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", ...track(mic), ...track(voice),
      "-filter_complex", "amerge=inputs=2", "-c:a", "libopus", "-f", "ogg", output]);
    await rename(output, audioPath);
    return audioPath;
  } catch {
    await rm(output, { force: true });
    const wavPath = join(dataDir, "calls", `${id}.wav`);
    try {
      await writeStereoWav(mic, voice, wavPath, length);
      return wavPath;
    } catch (err) {
      await rm(wavPath, { force: true });
      throw err;
    }
  }
}

const dropTracks = async (files: CallFiles): Promise<void> => {
  await Promise.all(Object.values(files).map((path: string) => rm(path, { force: true })));
};

export interface RecoveredCall {
  id: string;
  startedAt: number;
  endedAt: number;
  initiator: string;
  chatSessionId?: string;
  turns: CallTurn[];
  audio: "ready" | "incomplete";
  ending: "interrupted" | "unanswered";
  /** Call it once the history has the call: only then the originals go. */
  settle: () => Promise<void>;
}

/** Rebuilds a call that a crash cut from what was on disk. Audio that cannot be read stays there. */
export async function recoverCall(dataDir: string, { id, startedAt, initiator }: { id: string; startedAt: number; initiator: string }): Promise<RecoveredCall> {
  const files = filesOf(dataDir, id);
  const lines = existsSync(files.turns) ? readFileSync(files.turns, "utf8").split("\n") : [];
  // The last line may be cut in half.
  const rows = lines.flatMap((line) => {
    try {
      return [JSON.parse(line) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
  const chatSessionId = rows.find((row) => typeof row["chatSessionId"] === "string")?.["chatSessionId"] as string | undefined;
  const turns = rows.filter((row) => typeof row["role"] === "string") as unknown as CallTurn[];
  const sizes = [files.mic, files.voice].map((path) => statSync(path, { throwIfNoEntry: false })?.size);
  const length = Math.max(...sizes.map((size) => (size ?? 0) - (size ?? 0) % 2));
  const heardMs = Math.round(length / BYTES_PER_MS);
  let path: string | undefined;
  if (length > 0 && !sizes.includes(undefined)) {
    try {
      for (const track of [files.mic, files.voice]) truncateSync(track, length);
      path = await encodeTracks(dataDir, id, length);
    } catch (err) {
      log.warn(`[call] interrupted recording kept as it was: ${String(err)}`);
    }
  }
  const endedAt = Math.max(startedAt + heardMs, turns.at(-1)?.at ?? 0);
  return {
    id, startedAt, endedAt, initiator, turns,
    ...(chatSessionId !== undefined ? { chatSessionId } : {}),
    audio: path === undefined ? "incomplete" : "ready",
    ending: lines.length === 0 && sizes.every((size) => size === undefined) ? "unanswered" : "interrupted",
    settle: async () => {
      endCallRecord(dataDir, id, endedAt, heardMs, path ?? null);
      if (path !== undefined) await dropTracks(files);
    },
  };
}

export function recordCall(dataDir: string, id: string, startedAt: number, initiator: string, chatSessionId?: string) {
  startCallRecord(dataDir, id, startedAt, initiator);
  mkdirSync(join(dataDir, "calls"), { recursive: true, mode: 0o700 });
  const files = filesOf(dataDir, id);
  appendFileSync(files.turns, `${JSON.stringify({ chatSessionId })}\n`, { mode: 0o600 });
  const mic = openSync(files.mic, "wx", 0o600);
  let voice: number;
  try {
    voice = openSync(files.voice, "wx", 0o600);
  } catch (err) {
    closeSync(mic);
    throw err;
  }
  const posAt = (at: number): number => Math.max(0, at - startedAt) * BYTES_PER_MS;
  let micPosition = 0;
  let voicePosition = 0;
  return {
    turn(turn: CallTurn) {
      appendFileSync(files.turns, `${JSON.stringify(turn)}\n`);
    },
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
      const durationMs = Math.round(length / BYTES_PER_MS);
      try {
        const stored = await encodeTracks(dataDir, id, length);
        endCallRecord(dataDir, id, at, durationMs, complete ? stored : null);
      } catch (err) {
        endCallRecord(dataDir, id, at, durationMs, null);
        throw err;
      }
      await dropTracks(files);
    },
  };
}
