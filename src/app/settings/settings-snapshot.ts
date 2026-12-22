// Settings snapshots and the live read path; keys never travel, only whether they exist.
import { processEnv } from "../../env.js";
import { DEFAULT_EMBEDDING_MODEL } from "../../memory/search/embedder.js";
import type { MemoryModelsStatus } from "../../memory/search/provisioning.js";
import { DEFAULT_RERANKER_MODEL } from "../../memory/search/reranker.js";
import type { VoiceModelsStatus } from "../../voice/provisioning.js";
import type { VoiceSettings } from "../../voice/speak.js";
import { DEFAULT_STT_MODEL } from "../../voice/transcribe.js";
import type { SearchChoice, SttChoice, VoiceChoice } from "./settings-store.js";
import { STT_PROVIDERS, sttProviderFromEnv } from "./settings-validate.js";

export interface VoiceOpenAiSnapshot {
  baseUrl: string;
  model: string;
  voice: string;
  format: "mp3" | "wav";
  hasKey: boolean;
}

export interface VoiceSnapshot {
  provider: string;
  voice: string;
  language: string;
  speed: number;
  /** Engines the person can pick: `phonon`, `openai` plus every configured external engine. */
  engines: string[];
  openai: VoiceOpenAiSnapshot;
  /** Background provisioning state for the local STT model and the Phonon voice. */
  models: VoiceModelsStatus;
}

export interface SttSnapshot {
  provider: string;
  language: string;
  model: string;
  baseUrl: string;
  hasKey: boolean;
}

export interface MemoryEmbedderSnapshot {
  provider: "local" | "http";
  baseUrl: string;
  model: string;
  hasKey: boolean;
}

export interface MemoryRerankerSnapshot {
  provider: "local" | "http" | "off";
  baseUrl: string;
  model: string;
  hasKey: boolean;
}

export interface MemorySnapshot {
  embedder: MemoryEmbedderSnapshot;
  reranker: MemoryRerankerSnapshot;
  /** Background provisioning state for the local embedder and reranker. */
  models: MemoryModelsStatus;
}

export interface SettingsSnapshot {
  voice: VoiceSnapshot;
  stt: SttSnapshot;
  memory: MemorySnapshot;
  compactionThreshold: number;
  /** Anonymous telemetry toggle; local usage is always recorded separately. */
  telemetry: { enabled: boolean };
}

export interface SettingsDeps {
  voice: () => VoiceSettings;
  stt: () => SttChoice;
  memory?: () => { embedder: MemoryEmbedderSnapshot; reranker: MemoryRerankerSnapshot };
  /** Background provisioning status for local models; defaults to idle. */
  voiceModels?: () => VoiceModelsStatus;
  memoryModels?: () => MemoryModelsStatus;
  /** Injected by tests; in the app it is the process environment. */
  env?: NodeJS.ProcessEnv;
  compactionThreshold: () => number;
  setVoice: (patch: VoiceChoice) => void;
  setStt: (patch: SttChoice) => void;
  setMemory?: (patch: SearchChoice) => void;
  setCompactionThreshold: (value: number) => void;
  telemetry?: () => { enabled: boolean };
  setTelemetry?: (enabled: boolean) => void;
}

function idleModels(): VoiceModelsStatus {
  return {
    stt: { state: "idle", progress: null, model: DEFAULT_STT_MODEL },
    tts: { state: "idle", progress: null, model: "phonon" },
  };
}

function idleMemoryModels(): MemoryModelsStatus {
  return {
    embedder: { state: "idle", progress: null, model: DEFAULT_EMBEDDING_MODEL },
    reranker: { state: "idle", progress: null, model: DEFAULT_RERANKER_MODEL },
  };
}

export function defaultMemory(): { embedder: MemoryEmbedderSnapshot; reranker: MemoryRerankerSnapshot } {
  return {
    embedder: { provider: "local", baseUrl: "", model: "", hasKey: false },
    reranker: { provider: "local", baseUrl: "", model: "", hasKey: false },
  };
}

export function readSettings(deps: SettingsDeps): SettingsSnapshot {
  const env = deps.env ?? processEnv();
  const voice = deps.voice();
  const sttChoice = deps.stt();
  const memory = deps.memory?.() ?? defaultMemory();
  const engines = [
    "phonon",
    "openai",
    ...Object.keys(voice.providers).filter((name) => name !== "phonon" && name !== "openai"),
  ];
  const language = sttChoice.language !== undefined ? sttChoice.language : (env["STT_LANGUAGE"] ?? "").trim();
  const sttProvider =
    sttChoice.provider === undefined
      ? sttProviderFromEnv(env)
      : STT_PROVIDERS.has(sttChoice.provider)
        ? sttChoice.provider
        : "local";
  const apiKey = (sttChoice.apiKey ?? "").trim();
  const openai = voice.openai;
  return {
    voice: {
      provider: voice.provider,
      voice: voice.voice,
      language: voice.language,
      speed: voice.speed,
      engines,
      openai: {
        baseUrl: (openai?.baseUrl ?? "").trim(),
        model: (openai?.model ?? "").trim(),
        voice: (openai?.voice ?? "").trim() || "alloy",
        format: openai?.format === "wav" ? "wav" : "mp3",
        hasKey: (openai?.apiKey ?? "").trim() !== "",
      },
      models: deps.voiceModels?.() ?? idleModels(),
    },
    stt: {
      provider: sttProvider,
      language,
      model: sttChoice.model ?? "",
      baseUrl: (sttChoice.baseUrl ?? "").trim(),
      hasKey: apiKey !== "",
    },
    memory: {
      embedder: { ...memory.embedder },
      reranker: { ...memory.reranker },
      models: deps.memoryModels?.() ?? idleMemoryModels(),
    },
    compactionThreshold: deps.compactionThreshold(),
    telemetry: { enabled: deps.telemetry?.().enabled ?? true },
  };
}
