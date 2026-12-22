// Validation of live settings patches before anything is applied.
import type { VoiceSettings } from "../../voice/speak.js";
import type { MemoryEmbedderSnapshot, MemoryRerankerSnapshot } from "./settings-snapshot.js";
import type {
  EmbedderChoice,
  RerankerChoice,
  SearchChoice,
  SttChoice,
  VoiceChoice,
  VoiceEngineChoice,
  VoiceOpenAiChoice,
} from "./settings-store.js";

export const STT_PROVIDERS = new Set(["local", "openai", "auto"]);

const VOICE_PATCH_KEYS = new Set(["provider", "voice", "language", "speed", "engine", "openai"]);
const OPENAI_PATCH_KEYS = new Set(["baseUrl", "apiKey", "model", "voice", "format"]);
const STT_PATCH_KEYS = new Set(["provider", "language", "model", "baseUrl", "apiKey"]);
const MEMORY_PATCH_KEYS = new Set(["embedder", "reranker"]);
const MEMORY_ENTRY_PATCH_KEYS = new Set(["provider", "baseUrl", "model", "apiKey"]);
const EMBEDDER_PROVIDERS = new Set(["local", "http"]);
const RERANKER_PROVIDERS = new Set(["local", "http", "off"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sttProviderFromEnv(env: NodeJS.ProcessEnv): string {
  const value = (env["KOU_STT_PROVIDER"] ?? "").trim().toLowerCase();
  if (STT_PROVIDERS.has(value)) return value;
  return "local";
}

function validateOpenAiPatch(raw: unknown): VoiceOpenAiChoice {
  if (!isRecord(raw)) throw new Error("voice.openai has to be an object");
  const unknown = Object.keys(raw).filter((key) => !OPENAI_PATCH_KEYS.has(key));
  if (unknown.length > 0) throw new Error(`voice.openai: unknown field ${unknown.join(", ")}`);
  const out: VoiceOpenAiChoice = {};
  for (const key of ["baseUrl", "apiKey", "model", "voice"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "string") throw new Error(`voice.openai.${key} has to be text`);
    out[key] = (raw[key] as string).trim();
  }
  if (raw["format"] !== undefined) {
    const format = raw["format"];
    if (format !== "mp3" && format !== "wav") {
      throw new Error('voice.openai.format has to be "mp3" or "wav"');
    }
    out.format = format;
  }
  return out;
}

export function validateVoicePatch(
  raw: unknown,
  current: VoiceSettings,
): VoiceChoice {
  if (!isRecord(raw)) throw new Error("voice has to be an object");
  const unknown = Object.keys(raw).filter((key) => !VOICE_PATCH_KEYS.has(key));
  if (unknown.length > 0) throw new Error(`voice: unknown field ${unknown.join(", ")}`);
  const out: VoiceChoice = {};
  if (raw["provider"] !== undefined) {
    if (typeof raw["provider"] !== "string" || raw["provider"].trim() === "") {
      throw new Error("voice.provider has to be text");
    }
    out.provider = raw["provider"].trim();
  }
  if (raw["voice"] !== undefined) {
    if (typeof raw["voice"] !== "string") throw new Error("voice.voice has to be text");
    out.voice = raw["voice"].trim();
  }
  if (raw["language"] !== undefined) {
    if (typeof raw["language"] !== "string" || raw["language"].trim() === "") {
      throw new Error("voice.language has to be text");
    }
    out.language = raw["language"].trim();
  }
  if (raw["speed"] !== undefined) {
    const speed = raw["speed"];
    if (typeof speed !== "number" || !Number.isFinite(speed) || speed < 0.5 || speed > 3) {
      throw new Error("voice.speed has to be a number between 0.5 and 3");
    }
    out.speed = speed;
  }
  if (raw["openai"] !== undefined) {
    out.openai = validateOpenAiPatch(raw["openai"]);
  }
  if (raw["engine"] !== undefined) {
    const engine = raw["engine"];
    if (!isRecord(engine)) throw new Error("voice.engine has to be an object");
    const name = typeof engine["name"] === "string" ? engine["name"].trim() : "";
    const command = typeof engine["command"] === "string" ? engine["command"].trim() : "";
    const format = engine["format"] === "mp3" ? "mp3" : engine["format"] === "wav" ? "wav" : "";
    if (Object.keys(engine).some((key) => !["name", "command", "format", "args"].includes(key))) {
      throw new Error("voice.engine: unknown field");
    }
    const args = engine["args"];
    if (!Array.isArray(args) || !args.every((item) => typeof item === "string")) {
      throw new Error("voice.engine.args has to be an array of strings");
    }
    if (name === "" || name === "phonon" || name === "openai") {
      throw new Error('voice.engine.name has to be a name other than "phonon" or "openai"');
    }
    if (command === "") throw new Error("voice.engine.command is required");
    if (format === "") throw new Error('voice.engine.format has to be "mp3" or "wav"');
    if (!args.some((arg) => arg.includes("{output}"))) {
      throw new Error("voice.engine.args has to include {output}");
    }
    const entry: VoiceEngineChoice = { command, args, format };
    out.providers = { [name]: entry };
  }
  const nextProvider = out.provider ?? current.provider;
  const available = new Set([
    "phonon",
    "openai",
    ...Object.keys(current.providers),
    ...Object.keys(out.providers ?? {}),
  ]);
  if (!available.has(nextProvider)) {
    throw new Error(
      `unknown voice engine "${nextProvider}" (use "phonon", "openai" or one of voice.providers)`,
    );
  }
  return out;
}

export function validateSttPatch(raw: unknown): SttChoice {
  if (!isRecord(raw)) throw new Error("stt has to be an object");
  const unknown = Object.keys(raw).filter((key) => !STT_PATCH_KEYS.has(key));
  if (unknown.length > 0) throw new Error(`stt: unknown field ${unknown.join(", ")}`);
  const out: SttChoice = {};
  if (raw["provider"] !== undefined) {
    if (typeof raw["provider"] !== "string") throw new Error("stt.provider has to be text");
    const provider = raw["provider"].trim();
    if (!STT_PROVIDERS.has(provider)) {
      throw new Error(
        `unknown transcription provider "${provider}" (expected local, openai or auto)`,
      );
    }
    out.provider = provider;
  }
  if (raw["language"] !== undefined) {
    if (typeof raw["language"] !== "string") throw new Error("stt.language has to be text");
    out.language = raw["language"].trim();
  }
  if (raw["model"] !== undefined) {
    if (typeof raw["model"] !== "string") throw new Error("stt.model has to be text");
    out.model = raw["model"].trim();
  }
  if (raw["baseUrl"] !== undefined) {
    if (typeof raw["baseUrl"] !== "string") throw new Error("stt.baseUrl has to be text");
    out.baseUrl = raw["baseUrl"].trim();
  }
  if (raw["apiKey"] !== undefined) {
    if (typeof raw["apiKey"] !== "string") throw new Error("stt.apiKey has to be text");
    out.apiKey = raw["apiKey"].trim();
  }
  return out;
}

function validateMemoryEntry(
  raw: unknown,
  kind: "embedder" | "reranker",
  current: { provider: string; baseUrl: string; model: string },
): EmbedderChoice | RerankerChoice {
  if (!isRecord(raw)) throw new Error(`memory.${kind} has to be an object`);
  const unknown = Object.keys(raw).filter((key) => !MEMORY_ENTRY_PATCH_KEYS.has(key));
  if (unknown.length > 0) throw new Error(`memory.${kind}: unknown field ${unknown.join(", ")}`);
  const out: { provider?: string; baseUrl?: string; model?: string; apiKey?: string } = {};
  if (raw["provider"] !== undefined) {
    if (typeof raw["provider"] !== "string") throw new Error(`memory.${kind}.provider has to be text`);
    const provider = raw["provider"].trim();
    if (kind === "embedder") {
      if (!EMBEDDER_PROVIDERS.has(provider)) {
        throw new Error(
          `unknown embedder provider "${provider}" (expected local or http; embeddings stay on)`,
        );
      }
    } else if (!RERANKER_PROVIDERS.has(provider)) {
      throw new Error(`unknown reranker provider "${provider}" (expected local, http or off)`);
    }
    out.provider = provider;
  }
  for (const key of ["baseUrl", "model", "apiKey"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "string") throw new Error(`memory.${kind}.${key} has to be text`);
    out[key] = (raw[key] as string).trim();
  }
  const provider = out.provider ?? current.provider;
  if (provider === "http") {
    const baseUrl = out.baseUrl ?? current.baseUrl;
    const model = out.model ?? current.model;
    if (baseUrl === "") throw new Error(`memory.${kind}.baseUrl is required for the http provider`);
    if (model === "") throw new Error(`memory.${kind}.model is required for the http provider`);
  }
  return out as EmbedderChoice | RerankerChoice;
}

export function validateTelemetryPatch(raw: unknown): boolean {
  if (!isRecord(raw)) throw new Error("telemetry has to be an object");
  const unknown = Object.keys(raw).filter((key) => key !== "enabled");
  if (unknown.length > 0) throw new Error(`telemetry: unknown field ${unknown.join(", ")}`);
  if (typeof raw["enabled"] !== "boolean") throw new Error("telemetry.enabled has to be a boolean");
  return raw["enabled"];
}

export function validateMemoryPatch(
  raw: unknown,
  current: { embedder: MemoryEmbedderSnapshot; reranker: MemoryRerankerSnapshot },
): SearchChoice {
  if (!isRecord(raw)) throw new Error("memory has to be an object");
  const unknown = Object.keys(raw).filter((key) => !MEMORY_PATCH_KEYS.has(key));
  if (unknown.length > 0) throw new Error(`memory: unknown field ${unknown.join(", ")}`);
  const out: SearchChoice = {};
  if (raw["embedder"] !== undefined) {
    out.embedder = validateMemoryEntry(
      raw["embedder"],
      "embedder",
      current.embedder,
    ) as EmbedderChoice;
  }
  if (raw["reranker"] !== undefined) {
    out.reranker = validateMemoryEntry(
      raw["reranker"],
      "reranker",
      current.reranker,
    ) as RerankerChoice;
  }
  return out;
}
