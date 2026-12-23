import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runExecFile } from "../tools/context/context.js";
import { openAiEndpoint } from "./openai-compatible.js";
import { phononChoice } from "./phonon-release.js";
import { residentPhonon } from "./phonon-resident.js";
import type { PhononRequest, PhononRunner } from "./phonon-runtime.js";
import {
  openAiVoiceSettings,
  type SpeechFormat,
  type TtsDegraded,
  type TtsOk,
  type VoiceSettings,
} from "./speak-types.js";

async function saveAudio(dir: string, bytes: Uint8Array, format: SpeechFormat): Promise<{ path: string; bytes: number }> {
  const abs = localAudioPath(dir, format);
  await mkdir(join(dir, "voice"), { recursive: true });
  await writeFile(abs, bytes);
  return { path: abs, bytes: bytes.byteLength };
}

function localAudioPath(dir: string, format: SpeechFormat): string {
  const short = randomUUID().replaceAll("-", "").slice(0, 8) || "req";
  return join(dir, "voice", `tts-${new Date().toISOString().slice(0, 10)}-${short}.${format}`);
}

export interface VoiceRuntimeDeps {
  /** Test seam: replaces the local Phonon runner so tests never download or spawn anything. */
  phonon?: PhononRunner;
  fetchFn?: typeof fetch;
}

async function defaultPhononRunner(input: PhononRequest): Promise<{ voice: string }> {
  if (process.env["NODE_TEST_CONTEXT"] !== undefined) {
    throw new Error("the local voice is disabled in tests; inject a Phonon test runner");
  }
  return residentPhonon.runAside(input);
}

export interface AttemptFailure {
  ok: false;
  reason: "engine-unavailable" | "provider-failed";
  message: string;
}

type AttemptOutcome = { ok: true; result: TtsOk } | AttemptFailure;

async function synthesizePhononAttempt(
  text: string,
  settings: VoiceSettings,
  dir: string,
  deps: VoiceRuntimeDeps,
  input: { voice?: string; language?: string },
): Promise<AttemptOutcome> {
  try {
    const chosen = phononChoice(input.language ?? settings.language, settings.voice);
    const language = input.language?.trim() || chosen.language;
    const voice = input.voice?.trim() ?? chosen.voice;
    const output = localAudioPath(dir, "wav");
    await mkdir(join(dir, "voice"), { recursive: true });
    const runner = deps.phonon ?? defaultPhononRunner;
    const result = await runner({
      dataDir: dir,
      text,
      language,
      voice,
      speed: settings.speed,
      output,
    });
    const bytes = await readFile(output);
    if (bytes.byteLength === 0) throw new Error("the local voice returned no audio");
    const spoken = (result.voice || voice || "default").trim();
    return {
      ok: true,
      result: {
        ok: true,
        path: output,
        bytes: bytes.byteLength,
        voice: `${spoken}/${language}`,
        provider: "phonon",
        format: "wav",
      },
    };
  } catch (err) {
    return {
      ok: false,
      reason: "provider-failed",
      message: `the local voice failed (${(err instanceof Error ? err.message : String(err)).slice(0, 300)})`,
    };
  }
}

interface OpenAiSynthesizeOptions {
  format: SpeechFormat;
  fetchFn?: typeof fetch;
}

export async function synthesizeOpenAiBytes(
  text: string,
  settings: VoiceSettings,
  opts: OpenAiSynthesizeOptions,
): Promise<{ audio: Uint8Array; voice: string; format: SpeechFormat }> {
  const cfg = openAiVoiceSettings(settings);
  if (cfg.baseUrl === "") throw new Error("OpenAI-compatible TTS requires a base URL");
  if (cfg.model === "") throw new Error("OpenAI-compatible TTS requires a model");
  const fetchFn = opts.fetchFn ?? fetch;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cfg.apiKey !== "") headers["Authorization"] = `Bearer ${cfg.apiKey}`;
  const res = await fetchFn(openAiEndpoint(cfg.baseUrl, "/audio/speech"), {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: cfg.model,
      input: text,
      voice: cfg.voice,
      response_format: opts.format,
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `OpenAI-compatible TTS HTTP ${res.status}${detail !== "" ? `: ${detail.slice(0, 500)}` : ""}`,
    );
  }
  const audio = new Uint8Array(await res.arrayBuffer());
  if (audio.byteLength === 0) throw new Error("OpenAI-compatible TTS returned no audio");
  return { audio, voice: cfg.voice, format: opts.format };
}

async function synthesizeOpenAiAttempt(
  text: string,
  settings: VoiceSettings,
  dir: string,
  format: SpeechFormat,
  deps: VoiceRuntimeDeps,
): Promise<AttemptOutcome> {
  try {
    const { audio, voice, format: actual } = await synthesizeOpenAiBytes(text, settings, {
      format,
      ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
    });
    const saved = await saveAudio(dir, audio, actual);
    return { ok: true, result: { ok: true, ...saved, voice, provider: "openai", format: actual } };
  } catch (err) {
    return {
      ok: false,
      reason: "provider-failed",
      message: `the OpenAI-compatible voice failed (${(err instanceof Error ? err.message : String(err)).slice(0, 300)})`,
    };
  }
}

/** An engine the person installs: `{text}` and `{output}` replace the arguments. */
async function synthesizeCommandAttempt(
  provider: string,
  text: string,
  settings: VoiceSettings,
  dir: string,
): Promise<AttemptOutcome> {
  const cfg = settings.providers[provider];
  if (cfg === undefined) {
    const known = Object.keys(settings.providers);
    return {
      ok: false,
      reason: "engine-unavailable",
      message: `no voice engine named "${provider}" is configured (voice.providers: ${known.length === 0 ? "none" : known.join(", ")})`,
    };
  }
  const target = join(dir, "voice", `tts-${randomUUID().replaceAll("-", "").slice(0, 8)}.${cfg.format}`);
  const args = cfg.args.map((a) => a.replaceAll("{text}", text).replaceAll("{output}", target));
  if (!args.some((a) => a.includes(target))) {
    return { ok: false, reason: "provider-failed", message: `voice engine "${provider}" must write to {output}` };
  }
  await mkdir(join(dir, "voice"), { recursive: true });
  try {
    const r = await runExecFile(cfg.command, args, { cwd: dir, timeoutMs: 60_000 });
    if (r.exitCode !== 0) {
      return {
        ok: false,
        reason: "provider-failed",
        message: `voice engine "${provider}" exited ${r.exitCode}: ${r.stderr.trim().slice(0, 300)}`,
      };
    }
    const bytes = await readFile(target);
    return {
      ok: true,
      result: {
        ok: true,
        path: target,
        bytes: bytes.byteLength,
        voice: provider,
        provider,
        format: cfg.format,
      },
    };
  } catch (err) {
    return {
      ok: false,
      reason: "provider-failed",
      message: `voice engine "${provider}" failed (${(err instanceof Error ? err.message : String(err)).slice(0, 300)})`,
    };
  }
}

function edgeRemovedAttempt(): AttemptFailure {
  return {
    ok: false,
    reason: "engine-unavailable",
    message: 'Edge TTS was removed: set voice.provider to "phonon", "openai" or one of voice.providers',
  };
}

const encodeAudio = promisify(execFile);

/** Calls stream and record WAV: an external engine that emits another format is converted. */
export async function toWavBytes(bytes: Uint8Array, format: SpeechFormat, dir: string): Promise<Uint8Array> {
  if (format === "wav") return bytes;
  const folder = join(dir, "voice");
  await mkdir(folder, { recursive: true });
  const input = join(folder, `tts-in-${randomUUID()}.${format}`);
  const output = join(folder, `tts-out-${randomUUID()}.wav`);
  await writeFile(input, bytes);
  try {
    await encodeAudio("ffmpeg", [
      "-nostdin",
      "-loglevel",
      "error",
      "-y",
      "-i",
      input,
      "-ar",
      "16000",
      "-ac",
      "1",
      output,
    ]);
    return await readFile(output);
  } finally {
    await Promise.all([rm(input, { force: true }), rm(output, { force: true })]);
  }
}

function openAiConfigured(settings: VoiceSettings): boolean {
  const cfg = openAiVoiceSettings(settings);
  return cfg.baseUrl !== "" && cfg.model !== "";
}

/** Ordered provider names: chosen first, then local Phonon, then a configured remote. */
export function attemptProviders(chosen: string, settings: VoiceSettings, fallback: boolean): string[] {
  const list: string[] = [];
  const add = (name: string): void => {
    if (name !== "" && !list.includes(name)) list.push(name);
  };
  add(chosen);
  if (fallback) {
    add("phonon");
    if (openAiConfigured(settings)) add("openai");
  }
  return list;
}

export async function runAttempt(
  provider: string,
  text: string,
  input: { voice?: string; language?: string },
  settings: VoiceSettings,
  dir: string,
  deps: VoiceRuntimeDeps,
  openAiFormat: SpeechFormat,
): Promise<AttemptOutcome> {
  if (provider === "edge") return edgeRemovedAttempt();
  if (provider === "phonon") {
    return synthesizePhononAttempt(text, settings, dir, deps, input);
  }
  if (provider === "openai") {
    return synthesizeOpenAiAttempt(text, settings, dir, openAiFormat, deps);
  }
  return synthesizeCommandAttempt(provider, text, settings, dir);
}

export function aggregateFailures(failures: AttemptFailure[]): TtsDegraded {
  const details = failures
    .map((failure) => failure.message)
    .filter((message) => message.trim() !== "")
    .join("; ");
  return {
    ok: false,
    reason: failures[0]?.reason ?? "provider-failed",
    message: `Voice synthesis failed (${details})`,
  };
}

