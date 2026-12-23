import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { runExecFile } from "../tools/context/context.js";
import { synthesisLimit } from "./phonon-process.js";
import {
  PHONON_RELEASE,
  PHONON_VOICES_REPO,
  PHONON_VOICES_REVISION,
  phononModelSpec,
  phononRuntimeRelease,
  phononVoiceNames,
  phononVoiceSpec,
} from "./phonon-release.js";

export interface PhononTarget {
  language: string;
  voice: string;
}

export interface PhononRequest extends PhononTarget {
  dataDir: string;
  text: string;
  speed: number;
  output: string;
}

/** Runs one synthesis into `output` and returns the voice label that will be reported. */
export type PhononRunner = (input: PhononRequest) => Promise<{ voice: string }>;

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const SYNTH_TIMEOUT_MS = 120_000;

function phononRoot(dataDir: string): string {
  return join(dataDir, "voice", "phonon");
}

function runtimeReleaseOrThrow(platform: NodeJS.Platform = process.platform, arch: string = process.arch) {
  const release = phononRuntimeRelease(platform, arch);
  if (release === undefined) {
    throw new Error(`local Phonon voice is not available on ${platform}-${arch}`);
  }
  return release;
}

function binaryPath(dataDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const release = runtimeReleaseOrThrow(platform, arch);
  return join(phononRoot(dataDir), "bin", release.dir, release.binary);
}

export function modelDir(dataDir: string, language: string): string {
  const spec = phononModelSpec(language);
  return join(phononRoot(dataDir), "models", spec.repo.split("/")[1] ?? `phonon-40m-${language}`);
}

export function voiceFilePath(dataDir: string, language: string, name: string): string {
  const spec = phononVoiceSpec(language, name);
  if (spec === undefined) {
    const available = phononVoiceNames(language);
    throw new Error(
      `unknown local voice "${name}" for language "${language}" (available: ${available.join(", ")})`,
    );
  }
  return join(phononRoot(dataDir), "voices", language, spec.file);
}

function fileHasBytesSync(path: string, bytes: number): boolean {
  try {
    return statSync(path).size === bytes;
  } catch {
    return false;
  }
}

async function fileHasBytes(path: string, bytes: number): Promise<boolean> {
  try {
    return (await stat(path)).size === bytes;
  } catch {
    return false;
  }
}

/** True when the runtime binary, the language model and the selected voice are on disk. */
export function phononAssetsCached(dataDir: string, target: PhononTarget): boolean {
  try {
    runtimeReleaseOrThrow();
    if (!existsSync(binaryPath(dataDir))) return false;
    const spec = phononModelSpec(target.language);
    const dir = modelDir(dataDir, target.language);
    if (!spec.files.every((file) => fileHasBytesSync(join(dir, file.name), file.bytes))) return false;
    const name = target.voice.trim();
    if (name === "") return true;
    const voiceSpec = phononVoiceSpec(target.language, name);
    if (voiceSpec === undefined) return false;
    const path = join(phononRoot(dataDir), "voices", target.language, voiceSpec.file);
    return existsSync(path) && statSync(path).size > 0;
  } catch {
    return false;
  }
}

async function download(url: string, dest: string, expectedBytes: number): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok || res.body === null) {
    throw new Error(`local Phonon download failed: HTTP ${res.status} for ${url}`);
  }
  await mkdir(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  let loaded = 0;
  const body = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  body.on("data", (chunk: Buffer) => {
    loaded += chunk.length;
  });
  try {
    await pipeline(body, createWriteStream(part));
    if (loaded !== expectedBytes) {
      throw new Error(`local Phonon download got ${loaded} bytes, expected ${expectedBytes}: ${url}`);
    }
    await rename(part, dest);
  } catch (err) {
    await rm(part, { force: true });
    throw err;
  }
}

function extract(archive: string, dir: string): void {
  mkdirSync(dir, { recursive: true });
  const systemTar = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe");
  const command = process.platform === "win32" && existsSync(systemTar) ? systemTar : "tar";
  const args = archive.endsWith(".zip") ? ["-xf", archive, "-C", dir] : ["-xzf", archive, "-C", dir];
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) {
    const detail = (result.stderr || result.error?.message || "tar failed").trim();
    throw new Error(`local Phonon could not extract the runtime: ${detail}`);
  }
}

const runtimesDownloaded = new Map<string, Promise<void>>();

function ensureRuntime(dataDir: string): Promise<void> {
  const binary = binaryPath(dataDir);
  if (existsSync(binary)) return Promise.resolve();
  const key = binary;
  const existing = runtimesDownloaded.get(key);
  if (existing !== undefined) return existing;
  const release = runtimeReleaseOrThrow();
  const task = (async () => {
    const dir = join(phononRoot(dataDir), "bin");
    const archivePath = join(dir, release.archive);
    const url = `https://github.com/gradium-ai/xn-ptts/releases/download/v${PHONON_RELEASE}/${release.archive}`;
    await download(url, archivePath, release.bytes);
    const digest = createHash("sha256").update(await readFile(archivePath)).digest("hex");
    if (digest !== release.sha256) {
      await rm(archivePath, { force: true });
      throw new Error(`local Phonon runtime checksum mismatch for ${release.archive}`);
    }
    extract(archivePath, dir);
    await rm(archivePath, { force: true });
    if (!existsSync(binary)) {
      throw new Error(`local Phonon runtime is missing ${release.binary} after extraction`);
    }
    if (process.platform !== "win32") await chmod(binary, 0o755);
  })().catch((err: unknown) => {
    runtimesDownloaded.delete(key);
    throw err;
  });
  runtimesDownloaded.set(key, task);
  return task;
}

const modelDownloads = new Map<string, Promise<void>>();

function ensureModel(dataDir: string, language: string): Promise<void> {
  const spec = phononModelSpec(language);
  const dir = modelDir(dataDir, language);
  if (spec.files.every((file) => fileHasBytesSync(join(dir, file.name), file.bytes))) {
    return Promise.resolve();
  }
  const existing = modelDownloads.get(dir);
  if (existing !== undefined) return existing;
  const task = (async () => {
    await mkdir(dir, { recursive: true });
    for (const file of spec.files) {
      const dest = join(dir, file.name);
      if (await fileHasBytes(dest, file.bytes)) continue;
      const url = `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${file.name}`;
      await download(url, dest, file.bytes);
    }
  })().catch((err: unknown) => {
    modelDownloads.delete(dir);
    throw err;
  });
  modelDownloads.set(dir, task);
  return task;
}

const voiceDownloads = new Map<string, Promise<void>>();

function ensureVoice(dataDir: string, language: string, name: string): Promise<void> {
  const trimmed = name.trim();
  if (trimmed === "") return Promise.resolve();
  const spec = phononVoiceSpec(language, trimmed);
  if (spec === undefined) {
    const available = phononVoiceNames(language);
    return Promise.reject(
      new Error(`unknown local voice "${trimmed}" for language "${language}" (available: ${available.join(", ")})`),
    );
  }
  const dest = join(phononRoot(dataDir), "voices", language, spec.file);
  if (existsSync(dest) && statSync(dest).size > 0) return Promise.resolve();
  const existing = voiceDownloads.get(dest);
  if (existing !== undefined) return existing;
  const url = `https://huggingface.co/${PHONON_VOICES_REPO}/resolve/${PHONON_VOICES_REVISION}/voices/${spec.file}`;
  const task = (async () => {
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`local Phonon voice download failed: HTTP ${res.status} for ${url}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error(`local Phonon voice download returned no data: ${url}`);
    await mkdir(dirname(dest), { recursive: true });
    await writeFileAtomic(dest, bytes);
  })().catch((err: unknown) => {
    voiceDownloads.delete(dest);
    throw err;
  });
  voiceDownloads.set(dest, task);
  return task;
}

async function writeFileAtomic(dest: string, bytes: Uint8Array): Promise<void> {
  const part = `${dest}.part`;
  await rm(part, { force: true });
  await writeFile(part, bytes);
  await rename(part, dest);
}

const targetsInstalled = new Map<string, Promise<void>>();

export async function ensurePhononInstalled(dataDir: string, target: PhononTarget): Promise<string> {
  const language = target.language.trim();
  const voice = target.voice.trim();
  const key = `${dataDir}|${language}|${voice.toLowerCase()}`;
  const existing = targetsInstalled.get(key);
  if (existing !== undefined) {
    await existing;
    return binaryPath(dataDir);
  }
  const task = (async () => {
    await ensureRuntime(dataDir);
    await ensureModel(dataDir, language);
    await ensureVoice(dataDir, language, voice);
  })().catch((err: unknown) => {
    targetsInstalled.delete(key);
    throw err;
  });
  targetsInstalled.set(key, task);
  await task;
  return binaryPath(dataDir);
}

/** Provision assets without starting a long-lived synthesizer. */
export async function warmPhonon(dataDir: string, target: PhononTarget): Promise<void> {
  await ensurePhononInstalled(dataDir, target);
}

/** Maps the person's speed multiplier (1 = natural) to Phonon's duration_delta condition. */
export function phononDurationDelta(speed: number): string {
  if (!Number.isFinite(speed) || speed <= 0) return "";
  const delta = Math.max(-0.5, Math.min(0.5, 1 / speed - 1));
  if (Math.abs(delta) < 0.005) return "";
  return delta.toFixed(2);
}

export async function runPhonon(request: PhononRequest): Promise<{ voice: string }> {
  const language = request.language.trim();
  const voice = request.voice.trim();
  const binary = await ensurePhononInstalled(request.dataDir, { language, voice });
  await mkdir(dirname(request.output), { recursive: true });
  const args = [
    "--model",
    modelDir(request.dataDir, language),
    "--lang",
    language,
    "--quant",
    "q8",
    "--device",
    "cpu",
  ];
  if (voice !== "") args.push("--voice", voiceFilePath(request.dataDir, language, voice));
  const delta = phononDurationDelta(request.speed);
  if (delta !== "") args.push("--condition", `duration_delta=${delta}`);
  args.push("-o", request.output, "--", request.text);
  const result = await runExecFile(binary, args, { cwd: request.dataDir, timeoutMs: synthesisLimit(SYNTH_TIMEOUT_MS, request.text) });
  if (result.exitCode !== 0) {
    // Only the last line: the ones before it repeat the text.
    const detail = (result.stderr.trim().split("\n").at(-1) || "no output").slice(0, 300);
    throw new Error(`ptts exited ${result.exitCode}: ${detail}`);
  }
  return { voice: voice === "" ? "default" : voice };
}
