import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, statSync } from "node:fs";
import { readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getModelCacheDir } from "../local-runtime/model.js";
import {
  COHERE_LOCAL_MODELS,
  LLAMA_RELEASE,
  listsVulkanDevice,
  modelSpec,
  runtimeRelease,
  type RuntimeRelease,
  type RuntimeVariant,
} from "./cohere-release.js";

const DEVICE_PROBE_TIMEOUT_MS = 10_000;

function hasVulkanLoader(): boolean {
  if (process.platform !== "win32") return false;
  const root = process.env["SystemRoot"] ?? "C:\\Windows";
  return existsSync(join(root, "System32", "vulkan-1.dll"));
}

function modelRoot(): string {
  return getModelCacheDir() ?? join(tmpdir(), "kou-models");
}

export function modelDir(model: string): string {
  const dir = join(modelRoot(), model);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function binDirFor(model: string, release: RuntimeRelease): string {
  return join(modelDir(model), release.dir);
}

/** The llama.cpp runtime is the same for every model: reuse the copy extracted for another. */
export function existingBinary(release: RuntimeRelease): string | undefined {
  for (const id of Object.keys(COHERE_LOCAL_MODELS)) {
    const candidate = join(modelRoot(), id, release.dir, release.binary);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function archiveUrl(name: string): string {
  return `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE}/${name}`;
}

async function fileHasBytes(path: string, bytes: number): Promise<boolean> {
  try {
    return (await stat(path)).size === bytes;
  } catch {
    return false;
  }
}

function fileHasBytesSync(path: string, bytes: number): boolean {
  try {
    return statSync(path).size === bytes;
  } catch {
    return false;
  }
}

function runtimeBinaryCached(): boolean {
  try {
    if (existingBinary(runtimeRelease(process.platform, "cpu")) !== undefined) return true;
    return (
      process.platform === "win32" &&
      existingBinary(runtimeRelease(process.platform, "vulkan")) !== undefined
    );
  } catch {
    return false;
  }
}

/** True when the model files and a runtime binary are already on disk; never spawns a process. */
export function isCohereCached(model: string): boolean {
  try {
    const spec = modelSpec(model);
    const dir = join(modelRoot(), model);
    return (
      fileHasBytesSync(join(dir, spec.decoder), spec.decoderBytes) &&
      fileHasBytesSync(join(dir, spec.mmproj), spec.mmprojBytes) &&
      runtimeBinaryCached()
    );
  } catch {
    return false;
  }
}

async function download(
  url: string,
  dest: string,
  expectedBytes: number,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  const res = await fetch(url);
  if (!res.ok || res.body === null) {
    throw new Error(`local Cohere STT download failed: HTTP ${res.status} for ${url}`);
  }
  const part = `${dest}.part`;
  let loaded = 0;
  const body = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  body.on("data", (chunk: Buffer) => {
    loaded += chunk.length;
    onProgress?.(Math.min(1, loaded / expectedBytes));
  });
  try {
    await pipeline(body, createWriteStream(part));
    if (loaded !== expectedBytes) {
      throw new Error(`local Cohere STT download got ${loaded} bytes, expected ${expectedBytes}: ${url}`);
    }
    await rename(part, dest);
  } catch (err) {
    await rm(part, { force: true });
    throw err;
  }
}

async function installRuntime(
  model: string,
  release: RuntimeRelease,
  onProgress?: (fraction: number) => void,
): Promise<string> {
  const binDir = binDirFor(model, release);
  const archivePath = join(modelDir(model), release.archive);
  try {
    await download(archiveUrl(release.archive), archivePath, release.archiveBytes, onProgress);
    const digest = createHash("sha256").update(await readFile(archivePath)).digest("hex");
    if (digest !== release.sha256) {
      throw new Error(`local Cohere STT runtime checksum mismatch for ${release.archive}`);
    }
    extract(archivePath, binDir, process.platform);
  } finally {
    await rm(archivePath, { force: true });
  }
  const binary = join(binDir, release.binary);
  if (!existsSync(binary)) {
    throw new Error(`local Cohere STT: ${release.binary} is missing from ${release.archive}`);
  }
  return binary;
}

function extract(archive: string, dir: string, platform: NodeJS.Platform): void {
  mkdirSync(dir, { recursive: true });
  const systemTar = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe");
  const command = platform === "win32" && existsSync(systemTar) ? systemTar : "tar";
  const args = archive.endsWith(".zip")
    ? ["-xf", archive, "-C", dir]
    : ["-xzf", archive, "-C", dir, "--strip-components=1"];
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) {
    const detail = (result.stderr || result.error?.message || "tar failed").trim();
    throw new Error(`local Cohere STT could not extract llama.cpp: ${detail}`);
  }
}

const filesTasks = new Map<string, Promise<void>>();
let runtimeVariant: RuntimeVariant | undefined;

function probeVulkanDevice(binary: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(value);
    };
    let child: ChildProcess;
    try {
      child = spawn(binary, ["--list-devices"], {
        cwd: dirname(binary),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolve(false);
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      finish(false);
    }, DEVICE_PROBE_TIMEOUT_MS);
    timer.unref();
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(code === 0 && listsVulkanDevice(output)));
  });
}

/** Downloads the llama.cpp runtime for the chosen variant when it is not cached yet. */
export async function ensureRuntime(
  model: string,
  release: RuntimeRelease,
  onProgress?: (fraction: number) => void,
): Promise<string> {
  return existingBinary(release) ?? installRuntime(model, release, onProgress);
}

async function pickRuntime(model: string): Promise<RuntimeVariant> {
  if (runtimeVariant !== undefined) return runtimeVariant;
  let variant: RuntimeVariant = "cpu";
  if (process.platform === "win32" && hasVulkanLoader()) {
    try {
      const vulkan = runtimeRelease(process.platform, "vulkan");
      const binary = await ensureRuntime(model, vulkan);
      if (await probeVulkanDevice(binary)) variant = "vulkan";
    } catch {
      // A failed download or a broken driver simply keeps the CPU runtime.
    }
  }
  runtimeVariant = variant;
  return variant;
}

async function downloadFiles(
  model: string,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  const spec = modelSpec(model);
  const dir = modelDir(model);
  const variant = await pickRuntime(model);
  const release = runtimeRelease(process.platform, variant);
  const modelPath = join(dir, spec.decoder);
  const mmprojPath = join(dir, spec.mmproj);
  const hfBase = `https://huggingface.co/${spec.repo}/resolve/${spec.revision}`;
  const totalBytes = release.archiveBytes + spec.decoderBytes + spec.mmprojBytes;
  let done = 0;
  const report = (fraction: number, bytes: number): void => {
    onProgress?.((done + fraction * bytes) / totalBytes);
  };

  await ensureRuntime(model, release, (fraction) => report(fraction, release.archiveBytes));
  done += release.archiveBytes;
  report(0, 0);

  if (!(await fileHasBytes(modelPath, spec.decoderBytes))) {
    await download(`${hfBase}/${spec.decoder}`, modelPath, spec.decoderBytes, (fraction) =>
      report(fraction, spec.decoderBytes),
    );
  }
  done += spec.decoderBytes;
  report(0, 0);

  if (!(await fileHasBytes(mmprojPath, spec.mmprojBytes))) {
    await download(`${hfBase}/${spec.mmproj}`, mmprojPath, spec.mmprojBytes, (fraction) =>
      report(fraction, spec.mmprojBytes),
    );
  }
  onProgress?.(1);
}

export function ensureFiles(model: string, onProgress?: (fraction: number) => void): Promise<void> {
  let task = filesTasks.get(model);
  if (task === undefined) {
    task = downloadFiles(model, onProgress).catch((err: unknown) => {
      filesTasks.delete(model);
      throw err;
    });
    filesTasks.set(model, task);
  }
  return task;
}


export function currentRuntimeVariant(): RuntimeVariant | undefined {
  return runtimeVariant;
}

export function setRuntimeVariant(value: RuntimeVariant): void {
  runtimeVariant = value;
}
