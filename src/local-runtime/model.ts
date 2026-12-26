// One-time notices for in-process ONNX models loaded via @huggingface/transformers.
// The library's progress events fire on cache hits as well, so "is this the first
// run?" is answered by looking at its filesystem cache instead. Kept out of the
// callers so embedder, reranker and STT log the same way.
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { env } from "../env.js";
import { log } from "../logger.js";

/** Where in-process models are cached, set once at boot from the resolved DATA_DIR.
 * transformers.js defaults to a `.cache` inside its own package directory, which is
 * root-owned and read-only in the container image (`USER node`), so the first
 * download would fail with EACCES there. */
let modelCacheDir: string | null = null;

/** Points the in-process model cache at `<dataDir>/models` (created if missing).
 * Called once by the composition root; tests and library use keep the default. */
export function configureModelCache(dataDir: string): void {
  modelCacheDir = join(dataDir, "models");
  try {
    mkdirSync(modelCacheDir, { recursive: true });
  } catch (err) {
    // A read-only DATA_DIR must not abort boot: the lane reports its own failure.
    log.warn(`[local-model] cannot create the model cache at ${modelCacheDir}: ${String(err)}`);
  }
}

/** The slice of the transformers.js environment this module configures. */
export interface TransformersEnv {
  cacheDir?: string | null;
}

/** Applies the configured cache dir. Each loader calls it right after its dynamic
 * import of transformers.js, so the library never enters the startup path. */
export function applyModelCache(renv: TransformersEnv): void {
  if (modelCacheDir !== null) renv.cacheDir = modelCacheDir;
}

/** Where local models are cached; null until the composition root configures it. */
export function getModelCacheDir(): string | null {
  return modelCacheDir;
}

/** Where a model comes from: an in-process ONNX model, an HTTP endpoint, or
 * "auto" (local when no endpoint is configured). */
export type ModelProvider = "local" | "http" | "auto" | "off";

export type LocalModelState = "idle" | "downloading" | "ready" | "error";

export interface LocalModelStatus {
  state: LocalModelState;
  progress: number | null;
  /** Its turn to download has not come yet. */
  queued?: true;
  model?: string;
  error?: string;
}

/**
 * Device for in-process ONNX models: GPU when the platform exposes one, CPU otherwise.
 * Windows uses DirectML; Linux only when an NVIDIA device is present. `KOU_ONNX_DEVICE=cpu`
 * forces CPU. Callers fall back to CPU (sticky per lane) if loading or inference fails,
 * so a missing driver never takes the lane down.
 */
export function localOnnxDevice(): "auto" | "cpu" {
  if (env.onnxDevice === "cpu") return "cpu";
  if (process.platform === "win32") return "auto";
  if (process.platform === "linux" && process.arch === "x64" && existsSync("/dev/nvidia0")) {
    return "auto";
  }
  return "cpu";
}

const cpuFallbacks = new Set<string>();

/** Device for one local ONNX lane: CPU for the rest of the process after a GPU failure. */
export function localOnnxDeviceFor(lane: string): "auto" | "cpu" {
  return cpuFallbacks.has(lane) ? "cpu" : localOnnxDevice();
}

/** Keeps later loads of this lane off a GPU that already failed at init or inference. */
export function fallBackLocalOnnxToCpu(lane: string): void {
  cpuFallbacks.add(lane);
}

export interface LocalModelNotice {
  progress_callback: (event: unknown) => void;
}

const WEIGHTS_FILE_RE = /\.(onnx|bin|safetensors|gguf)$/i;
const BYTES_PER_MB = 1024 * 1024;

function field(event: unknown, key: string): unknown {
  return typeof event === "object" && event !== null
    ? (event as Record<string, unknown>)[key]
    : undefined;
}

/** transformers.js caches each repo under `<cacheDir>/<model_id>/`; an interrupted download leaves it partial. */
export function isModelCached(cacheDir: string | null | undefined, model: string): boolean {
  if (model === "" || typeof cacheDir !== "string" || cacheDir === "") return false;
  try {
    const weights = filesUnder(join(cacheDir, model)).filter((path) => path.toLowerCase().endsWith(".onnx"));
    return weights.length > 0 && weights.every(onnxFileComplete);
  } catch {
    return false;
  }
}

/**
 * ONNX ModelProto top-level protobuf framing must consume the whole file; a truncated download
 * ends inside a field or declares a payload longer than what remains. Only field headers are
 * read, so the cost does not depend on the model size.
 */
export function onnxFileComplete(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    let pos = 0;
    const nextByte = (): number | null => {
      if (pos >= size) return null;
      const buf = Buffer.alloc(1);
      if (readSync(fd, buf, 0, 1, pos) !== 1) return null;
      pos += 1;
      return buf[0]!;
    };
    const varint = (): number | null => {
      let value = 0;
      let shift = 0;
      for (let i = 0; i < 10; i += 1) {
        const b = nextByte();
        if (b === null) return null;
        value += (b & 0x7f) * 2 ** shift;
        if ((b & 0x80) === 0) return value;
        shift += 7;
        if (shift > 49) return null;
      }
      return null;
    };
    while (pos < size) {
      const tag = varint();
      if (tag === null) return false;
      const wire = tag % 8;
      if (wire === 0) {
        if (varint() === null) return false;
      } else if (wire === 1) {
        pos += 8;
      } else if (wire === 2) {
        const length = varint();
        if (length === null) return false;
        pos += length;
      } else if (wire === 5) {
        pos += 4;
      } else {
        return false;
      }
      if (pos > size) return false;
    }
    return pos === size;
  } finally {
    closeSync(fd);
  }
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

async function cachedFileValid(path: string): Promise<boolean> {
  const lower = path.toLowerCase();
  if (lower.endsWith(".onnx")) return onnxFileComplete(path);
  if (lower.endsWith(".json")) {
    try {
      JSON.parse(await readFile(path, "utf8"));
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * transformers.js trusts any existing file in its cache, and one failed session creation poisons
 * its module-level init promise for the rest of the process. A server killed mid-download leaves
 * a truncated file, so the cache is checked before loading and dropped when any file is broken.
 */
export async function purgeCorruptModelCache(
  cacheDir: string | null | undefined,
  model: string,
): Promise<boolean> {
  if (model === "" || typeof cacheDir !== "string" || cacheDir === "") return false;
  const dir = join(cacheDir, model);
  if (!existsSync(dir)) return false;
  let files: string[];
  try {
    files = filesUnder(dir);
  } catch {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return true;
  }
  for (const file of files) {
    if (await cachedFileValid(file)) continue;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return true;
  }
  return false;
}


/**
 * Emits the one-time log line for a local model and aggregates the library's per-file
 * download events into one 0..1 fraction for callers that show progress. A cached model
 * is confirmed immediately; otherwise the download notice waits for the first weights
 * file so it can report a real size (or the published `sizeHintMb` for the defaults).
 */
export function modelNotice(
  model: string,
  sizeHintMb: number,
  cached: boolean,
  onProgress?: (progress: number) => void,
): LocalModelNotice {
  const totals = new Map<string, number>();
  const loaded = new Map<string, number>();
  const reportProgress = (event: unknown): void => {
    if (onProgress === undefined) return;
    const status = field(event, "status");
    const file = field(event, "file");
    if (typeof file !== "string" || file === "") return;
    if (status === "initiate") {
      if (!totals.has(file)) totals.set(file, 0);
      if (!loaded.has(file)) loaded.set(file, 0);
    } else if (status === "progress" || status === "download") {
      const total = field(event, "total");
      const done = field(event, "loaded");
      if (typeof total === "number" && total > 0) totals.set(file, total);
      if (typeof done === "number" && done >= 0) loaded.set(file, done);
    } else if (status === "done") {
      const total = field(event, "total");
      if (typeof total === "number" && total > 0) totals.set(file, total);
      const totalForFile = totals.get(file);
      if (totalForFile !== undefined && totalForFile > 0) loaded.set(file, totalForFile);
    } else {
      return;
    }
    let sumTotal = 0;
    let sumLoaded = 0;
    for (const [name, bytes] of totals) {
      if (bytes <= 0) continue;
      sumTotal += bytes;
      sumLoaded += Math.min(loaded.get(name) ?? 0, bytes);
    }
    if (sumTotal > 0) onProgress(sumLoaded / sumTotal);
  };
  if (cached) {
    console.info(`[kou] loaded local model ${model}`);
    return { progress_callback: reportProgress };
  }
  let announced = false;
  const progress_callback = (event: unknown): void => {
    reportProgress(event);
    if (announced) return;
    const status = field(event, "status");
    if (status !== "download" && status !== "progress") return;
    const file = field(event, "file");
    if (typeof file !== "string" || !WEIGHTS_FILE_RE.test(file)) return;
    const total = field(event, "total");
    const fromBytes = typeof total === "number" ? Math.round(total / BYTES_PER_MB) : 0;
    const sizeMb = sizeHintMb > 0 ? sizeHintMb : fromBytes;
    if (sizeMb === 0) return;
    announced = true;
    console.info(`[kou] downloading model ${model} (~${sizeMb}MB, first run only)...`);
  };
  return { progress_callback };
}
