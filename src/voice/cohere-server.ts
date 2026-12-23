import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { availableParallelism, constants, setPriority } from "node:os";
import { dirname, join } from "node:path";
import { splitAudioForTranscription } from "./audio-chunks.js";
import type { AsrPipeline } from "./asr-local.js";
import { cohereServerArgs, modelSpec, runtimeRelease, type RuntimeVariant } from "./cohere-release.js";
import { currentRuntimeVariant, ensureFiles, ensureRuntime, existingBinary, modelDir, setRuntimeVariant } from "./cohere-runtime.js";

const CHUNK_SECONDS = 35;
const IDLE_MS = 5 * 60_000;
const START_TIMEOUT_MS = 120_000;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

interface RunningServer {
  model: string;
  child: ChildProcess;
  baseUrl: string;
  timer?: NodeJS.Timeout;
}

let server: RunningServer | undefined;
let starting: { model: string; promise: Promise<string> } | undefined;
let exitHooked = false;
let holds = 0;

/** Keeps llama-server alive until the returned release is called. */
export function holdCohereServer(): () => void {
  holds += 1;
  if (server?.timer !== undefined) {
    clearTimeout(server.timer);
    server.timer = undefined;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    if (holds === 0) touchIdle();
  };
}

function stopServer(): void {
  if (server === undefined) return;
  const { child, timer } = server;
  server = undefined;
  if (timer !== undefined) clearTimeout(timer);
  try {
    child.kill();
  } catch {
    // Already gone.
  }
}

function touchIdle(): void {
  if (server === undefined) return;
  if (server.timer !== undefined) clearTimeout(server.timer);
  server.timer = undefined;
  if (holds > 0) return;
  server.timer = setTimeout(stopServer, IDLE_MS);
  server.timer.unref();
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function startServer(model: string, variant: RuntimeVariant): Promise<string> {
  const platform = process.platform;
  const spec = modelSpec(model);
  const dir = modelDir(model);
  const release = runtimeRelease(platform, variant);
  const binary = existingBinary(release);
  if (binary === undefined) {
    throw new Error(`local Cohere STT: ${release.binary} is not installed`);
  }
  const port = await freePort();
  const threads = Math.max(1, Math.min(8, availableParallelism()));
  const child = spawn(
    binary,
    cohereServerArgs({
      decoderPath: join(dir, spec.decoder),
      mmprojPath: join(dir, spec.mmproj),
      port,
      threads,
      variant,
    }),
    { cwd: dirname(binary), windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-2000);
  });
  let spawnError: Error | undefined;
  child.once("error", (err) => {
    spawnError = err;
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (spawnError !== undefined)
      throw new Error(`local Cohere STT could not start: ${spawnError.message}`);
    if (child.exitCode !== null) {
      throw new Error(
        `local Cohere STT server exited with code ${child.exitCode}: ${stderr.trim().slice(-500)}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) {
        if (!exitHooked) {
          exitHooked = true;
          process.once("exit", stopServer);
        }
        // llama-server lowers its own priority while it loads, and then any busy program delays
        // the text. On the CPU build it uses every core, so going above the rest would freeze them.
        const { PRIORITY_ABOVE_NORMAL, PRIORITY_NORMAL } = constants.priority;
        try {
          setPriority(child.pid!, variant === "vulkan" ? PRIORITY_ABOVE_NORMAL : PRIORITY_NORMAL);
        } catch {
          // Linux only lets a privileged process raise it.
        }
        server = { model, child, baseUrl };
        child.once("exit", () => {
          if (server?.child === child) stopServer();
        });
        touchIdle();
        return baseUrl;
      }
    } catch {
      // Not listening yet.
    }
    await sleep(150);
  }
  try {
    child.kill();
  } catch {
    // Already gone.
  }
  throw new Error(
    `local Cohere STT server did not become ready within ${START_TIMEOUT_MS / 1000} s`,
  );
}

async function ensureServer(model: string): Promise<string> {
  for (;;) {
    if (server !== undefined && server.child.exitCode === null) {
      if (server.model === model) {
        touchIdle();
        return server.baseUrl;
      }
      stopServer();
    }
    if (starting !== undefined) {
      if (starting.model === model) return starting.promise;
      await starting.promise.catch(() => undefined);
      continue;
    }
    const entry: { model: string; promise: Promise<string> } = {
      model,
      promise: Promise.resolve(""),
    };
    const task = (async () => {
      await ensureFiles(model);
      const variant = currentRuntimeVariant() ?? "cpu";
      try {
        return await startServer(model, variant);
      } catch (err) {
        if (variant !== "vulkan") throw err;
        // The GPU runtime failed (driver, VRAM or device issue): keep working on CPU.
        setRuntimeVariant("cpu");
        await ensureRuntime(model, runtimeRelease(process.platform, "cpu"));
        return await startServer(model, "cpu");
      }
    })().finally(() => {
      if (starting === entry) starting = undefined;
    });
    entry.promise = task;
    starting = entry;
    return task;
  }
}

function encodeWav16(samples: Float32Array, sampleRate = 16_000): Uint8Array {
  const data = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0));
    data[i] = Math.round(value * 32767);
  }
  const buffer = new ArrayBuffer(44 + data.byteLength);
  const view = new DataView(buffer);
  const write = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + data.byteLength, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, data.byteLength, true);
  new Uint8Array(buffer, 44).set(new Uint8Array(data.buffer));
  return new Uint8Array(buffer);
}

export interface CohereRequestOpts {
  baseUrl: string;
  model: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

/** Splits 16 kHz samples into <=35 s pieces and transcribes each one through llama-server. */
export async function transcribeCohereSamples(
  samples: Float32Array,
  language: string | undefined,
  opts: CohereRequestOpts,
): Promise<string> {
  const chunks = await splitAudioForTranscription(encodeWav16(samples), "audio.wav", {
    maxSeconds: CHUNK_SECONDS,
  });
  const fetchFn = opts.fetchFn ?? fetch;
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const lang = language?.trim() ?? "";
  const texts: string[] = [];
  for (const chunk of chunks) {
    const form = new FormData();
    form.append(
      "file",
      new Blob([chunk.bytes as unknown as ArrayBuffer], { type: "audio/wav" }),
      "audio.wav",
    );
    form.append("model", opts.model);
    form.append("response_format", "json");
    // Greedy decoding: llama-server defaults to temperature 0.8, which makes the model
    // hallucinate words and punctuation on short, silent or ambiguous pieces.
    form.append("temperature", "0");
    if (lang !== "") form.append("language", lang);
    const res = await fetchFn(`${baseUrl}/v1/audio/transcriptions`, { method: "POST", body: form, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `Local Cohere STT HTTP ${res.status}${detail !== "" ? `: ${detail.slice(0, 500)}` : ""}`,
      );
    }
    const data = (await res.json()) as { text?: unknown };
    const text = typeof data.text === "string" ? data.text.trim() : "";
    if (text !== "") texts.push(text);
  }
  return texts.join(" ");
}

/** Downloads the runtime and model if needed, starts llama-server and returns its pipeline. */
export async function loadCohereAsr(
  model: string,
  onProgress?: (progress: number) => void,
): Promise<AsrPipeline> {
  modelSpec(model);
  await ensureFiles(model, onProgress);
  await ensureServer(model);
  return async (audio, options) => {
    const baseUrl = await ensureServer(model);
    return { text: await transcribeCohereSamples(audio, options.language, { baseUrl, model, ...(options.signal ? { signal: options.signal } : {}) }) };
  };
}
