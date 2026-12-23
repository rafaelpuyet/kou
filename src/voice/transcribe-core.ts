import { env, processEnv } from "../env.js";
import { openAiEndpoint } from "./openai-compatible.js";
import { splitAudioForTranscription } from "./audio-chunks.js";
import { decodeAacFile, decodeAudio, detectContainer, type AudioDecoderSeams } from "./audio-decode.js";
import { DEFAULT_STT_MODEL, asrFor, loadAsr, resolveLocalSttModel, type AsrLoader, type LocalTranscribeOpts } from "./asr-local.js";

type TranscribeOk = { ok: true; text: string; provider?: string };
type TranscribeDegraded = {
  ok: false;
  reason: "no-key" | "no-speech" | "provider-failed" | "unsupported-format";
  message: string;
};
export type TranscribeResult = TranscribeOk | TranscribeDegraded;

export type SttProvider = "local" | "openai" | "auto";

const STT_PROVIDERS: ReadonlySet<string> = new Set(["local", "openai", "auto"]);

export interface TranscribeOpts {
  filename?: string;
  language?: string;

  /** What the person probably speaks, for audio too short to tell the language by itself. */
  likelyLanguage?: string;

  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  model?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;

  provider?: SttProvider;

  /** `false` runs only the selected provider (used by the settings test button). */
  fallback?: boolean;

  loadAsr?: AsrLoader;

  decoders?: AudioDecoderSeams;

  /** Stops the work when nobody waits for the text any more. */
  signal?: AbortSignal;
}

function resolveProvider(opts?: TranscribeOpts): SttProvider {
  if (opts?.provider !== undefined) return opts.provider;
  const source = opts?.env ?? processEnv();
  const fromEnv = (source["KOU_STT_PROVIDER"] ?? env.sttProvider ?? "").trim().toLowerCase();
  if (STT_PROVIDERS.has(fromEnv)) return fromEnv as SttProvider;
  return "local";
}

function openAiKeyFrom(opts?: TranscribeOpts): string {
  return opts?.apiKey !== undefined ? opts.apiKey.trim() : "";
}

export function sttLanguage(source: NodeJS.ProcessEnv = processEnv()): string | undefined {
  const v = (source["STT_LANGUAGE"] ?? "").trim();
  return v === "" ? undefined : v;
}

/** Below four seconds the model confuses languages and may answer in another script. */
const DETECTABLE_SAMPLES = 4 * 16_000;

export async function transcribeLocal(
  audio: Uint8Array | Float32Array,
  opts: LocalTranscribeOpts = {},
): Promise<TranscribeOk> {
  const samples = audio instanceof Float32Array ? audio : await decodeAudio(audio, opts.decoders);
  if (samples.length === 0) throw new Error("empty audio: nothing to transcribe");
  const model = resolveLocalSttModel(opts.model);
  const asr = await asrFor(model, opts.load ?? loadAsr);
  const language = opts.language?.trim() || (samples.length < DETECTABLE_SAMPLES ? opts.likelyLanguage?.trim() : undefined);
  const out = await asr(
    samples,
    {
      ...(language !== undefined && language !== "" ? { language } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    },
  );
  const text = (Array.isArray(out) ? out.map((part) => part.text) : [out.text]).join(" ").trim();
  if (text === "") throw new Error("local STT returned empty text");
  return { ok: true, text, provider: "local" };
}

function audioForm(
  audio: Uint8Array,
  filename: string,
  fields: Record<string, string>,
): FormData {
  const form = new FormData();
  form.append("file", new Blob([audio as unknown as ArrayBuffer]), filename);
  for (const [key, value] of Object.entries(fields)) {
    if (value !== "") form.append(key, value);
  }
  return form;
}

async function transcribeOpenAI(
  audio: Uint8Array,
  opts: TranscribeOpts | undefined,
  key: string,
  model: string,
  baseUrl: string,
): Promise<string> {
  if (audio.byteLength === 0) throw new Error("empty audio: nothing to transcribe");
  if (baseUrl.trim() === "") {
    throw new Error("OpenAI-compatible STT requires a base URL");
  }
  if (model.trim() === "") {
    throw new Error("OpenAI-compatible STT requires a model (for example whisper-1)");
  }
  const fetchFn = opts?.fetchFn ?? fetch;
  const filename = (opts?.filename ?? "audio.wav").trim() || "audio.wav";
  const form = audioForm(audio, filename, {
    model: model.trim(),
    language: opts?.language?.trim() ?? "",
    response_format: "json",
  });
  const headers: Record<string, string> = {};
  if (key !== "") headers["Authorization"] = `Bearer ${key}`;
  const res = await fetchFn(openAiEndpoint(baseUrl, "/audio/transcriptions"), {
    method: "POST",
    headers,
    body: form,
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `OpenAI-compatible STT HTTP ${res.status}${detail !== "" ? `: ${detail.slice(0, 500)}` : ""}`,
    );
  }
  const data = (await res.json()) as { text?: unknown };
  if (typeof data.text !== "string" || data.text.trim() === "") {
    throw new Error("OpenAI-compatible STT returned empty text");
  }
  return data.text;
}

type AttemptName = "local" | "openai";

interface Attempt {
  name: AttemptName;
  run: () => Promise<string>;
}

/**
 * Transcription fallback chain: the chosen provider first, the local default model next,
 * and any other configured remote provider after that, without duplicates. M4A/AAC skips
 * the local attempt because it cannot decode those containers.
 */
export async function transcribeAudio(
  audio: Uint8Array,
  opts?: TranscribeOpts,
): Promise<TranscribeResult> {
  if (audio.byteLength === 0) throw new Error("empty audio: nothing to transcribe");
  const filename = (opts?.filename ?? "audio.wav").trim() || "audio.wav";
  const chunks = await splitAudioForTranscription(audio, filename, {}, (bytes) =>
    decodeAudio(bytes, {
      ...opts?.decoders,
      mp4: opts?.decoders?.mp4 ?? decodeAacFile,
      aac: opts?.decoders?.aac ?? decodeAacFile,
    }),
  );
  if (chunks.length === 1) {
    const only = chunks[0]!;
    return transcribeWhole(only.bytes, only.bytes === audio ? opts : { ...opts, filename: only.filename });
  }
  const texts: string[] = [];
  let provider: string | undefined;
  for (const chunk of chunks) {
    const result = await transcribeWhole(chunk.bytes, { ...opts, filename: chunk.filename });
    if (result.ok) {
      const text = result.text.trim();
      if (text !== "") texts.push(text);
      if (provider === undefined) provider = result.provider;
      continue;
    }
    if (result.reason === "no-speech") continue;
    return result;
  }
  if (texts.length === 0) {
    return { ok: false, reason: "no-speech", message: "no speech was recognized" };
  }
  return { ok: true, text: texts.join(" "), ...(provider !== undefined ? { provider } : {}) };
}

async function transcribeWhole(
  audio: Uint8Array,
  opts?: TranscribeOpts,
): Promise<TranscribeResult> {
  if (audio.byteLength === 0) throw new Error("empty audio: nothing to transcribe");
  const provider = resolveProvider(opts);
  const language = opts?.language?.trim() ?? "";
  const container = detectContainer(audio);
  const remoteOnly = container === "mp4" || container === "aac";
  const openAiBase = opts?.baseUrl?.trim() ?? "";
  const openAiModel = opts?.model?.trim() ?? "";
  const openAiConfigured = openAiBase !== "" && openAiModel !== "";

  const localModel =
    provider === "local" ? opts?.model?.trim() || DEFAULT_STT_MODEL : DEFAULT_STT_MODEL;
  const localAttempt = (): Attempt => ({
    name: "local",
    run: async () => {
      const out = await transcribeLocal(audio, {
        model: localModel,
        ...(language !== "" ? { language } : {}),
        ...(opts?.likelyLanguage !== undefined ? { likelyLanguage: opts.likelyLanguage } : {}),
        ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
        ...(opts?.loadAsr !== undefined ? { load: opts.loadAsr } : {}),
        ...(opts?.decoders !== undefined ? { decoders: opts.decoders } : {}),
      });
      return out.text;
    },
  });
  const openAiAttempt = (): Attempt => ({
    name: "openai",
    run: () => transcribeOpenAI(audio, opts, openAiKeyFrom(opts), openAiModel, openAiBase),
  });

  let chosen: AttemptName;
  if (provider === "auto") {
    chosen = openAiConfigured ? "openai" : "local";
  } else {
    chosen = provider;
  }

  const attempts: Attempt[] = [];
  const add = (attempt: Attempt): void => {
    if (attempts.some((entry) => entry.name === attempt.name)) return;
    if (remoteOnly && attempt.name === "local") return;
    attempts.push(attempt);
  };
  const attemptFor = (name: AttemptName): Attempt =>
    name === "local" ? localAttempt() : openAiAttempt();

  add(attemptFor(chosen));
  if (opts?.fallback !== false) {
    add(localAttempt());
    if (openAiConfigured) add(openAiAttempt());
  }

  if (attempts.length === 0) {
    return {
      ok: false,
      reason: "unsupported-format",
      message:
        "M4A/AAC audio needs an OpenAI-compatible STT provider: local STT only decodes WAV, Ogg/Opus and MP3. Configure a remote provider in Settings.",
    };
  }

  const failures: Array<{ name: string; message: string }> = [];
  for (const attempt of attempts) {
    opts?.signal?.throwIfAborted();
    try {
      const text = await attempt.run();
      return { ok: true, text, provider: attempt.name };
    } catch (err) {
      failures.push({
        name: attempt.name,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const details = failures.map((failure) => `${failure.name}: ${failure.message}`).join("; ");
  const allEmpty =
    failures.length > 0 && failures.every((failure) => /returned empty text$/i.test(failure.message));
  if (allEmpty) {
    return { ok: false, reason: "no-speech", message: "no speech was recognized" };
  }
  const remoteHint =
    remoteOnly ? " M4A/AAC audio needs an OpenAI-compatible STT provider." : "";
  const allConfigMissing = failures.every(
    (failure) =>
      /missing api key/i.test(failure.message) ||
      /requires a base url/i.test(failure.message) ||
      /requires a model/i.test(failure.message),
  );
  return {
    ok: false,
    reason: allConfigMissing ? "no-key" : "provider-failed",
    message: `Transcription failed (${details}).${remoteHint}`,
  };
}

