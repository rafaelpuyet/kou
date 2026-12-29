import { asObject, list, str } from "./parse";

export interface CatalogModel {
  id: string;
  context: number | null;
  images: boolean;
  reasoning: boolean | null;
  /** Published by the provider, from less to more; absent when it does not say. */
  reasoningLevels?: string[];
  free?: boolean;
  /** Added by hand because the provider does not publish it. */
  custom?: boolean;
}

export interface ModelProvider {
  name: string;
  baseURL: string;
  models: CatalogModel[];
  decisionModels?: string[];
  /** Absent on older servers. */
  origin?: "account" | "key" | "config";
  /** The name the person gave it. */
  label?: string;
}

export interface ModelCatalog {
  providers: ModelProvider[];
  levels: string[];
  currentModel: string;
  currentReasoning: string;
}

export type LocalModelState = "idle" | "downloading" | "ready" | "error";

export interface LocalModelStatus {
  state: LocalModelState;
  progress: number | null;
  model: string;
  error: string;
}

export interface VoiceModelsStatus {
  stt: LocalModelStatus;
  tts: LocalModelStatus;
}

export const DEFAULT_EMBEDDING_MODEL = "onnx-community/Qwen3-Embedding-0.6B-ONNX";
export const DEFAULT_RERANKER_MODEL = "onnx-community/Qwen3-Reranker-0.6B-ONNX";

export interface MemoryModelsStatus {
  embedder: LocalModelStatus;
  reranker: LocalModelStatus;
}

export interface MemoryEmbedderSettings {
  provider: "local" | "http";
  baseUrl: string;
  model: string;
  hasKey: boolean;
}

export interface MemoryRerankerSettings {
  provider: "local" | "http" | "off";
  baseUrl: string;
  model: string;
  hasKey: boolean;
}

export interface MemorySettings {
  embedder: MemoryEmbedderSettings;
  reranker: MemoryRerankerSettings;
  models: MemoryModelsStatus;
}

export interface VoiceOpenAiSettings {
  baseUrl: string;
  model: string;
  voice: string;
  format: "mp3" | "wav";
  hasKey: boolean;
}

export interface VoiceSettings {
  provider: string;
  voice: string;
  language: string;
  speed: number;
  engines: string[];
  openai: VoiceOpenAiSettings;
  models: VoiceModelsStatus;
}

export interface SttSettings {
  provider: string;
  language: string;
  model: string;
  baseUrl: string;
  hasKey: boolean;
}

export interface Integration {
  name: string;
  version: string;
  active: boolean;
  tools: string[];
}

export interface Inventory {
  mcp: Integration[];
  loading: boolean;
}
export function parseCatalogModel(raw: unknown): CatalogModel {
  const json = asObject(raw);
  const levels = list(json.reasoningLevels).filter((level): level is string => typeof level === "string" && level !== "");
  return {
    id: str(json.id),
    context: typeof json.context === "number" ? json.context : null,
    images: json.images === true,
    reasoning: typeof json.reasoning === "boolean" ? json.reasoning : null,
    free: json.free === true,
    ...(json.custom === true ? { custom: true } : {}),
    ...(levels.length > 0 ? { reasoningLevels: levels } : {}),
  };
}

export function parseModelCatalog(raw: unknown): ModelCatalog {
  const json = asObject(raw);
  const providers = list(json.providers)
    .map((item) => asObject(item))
    .map((item): ModelProvider => ({
      name: str(item.name),
      baseURL: str(item.baseURL),
      models: list(item.models)
        .map(parseCatalogModel)
        .filter((model) => model.id.length > 0),
      decisionModels: list(item.decisionModels).filter(
        (id): id is string => typeof id === "string" && id.trim() !== "",
      ),
      ...(item.origin === "account" || item.origin === "key" || item.origin === "config" ? { origin: item.origin } : {}),
      ...(str(item.label) ? { label: str(item.label) } : {}),
    }))
    .filter((provider) => provider.name.length > 0);
  const current = asObject(json.current);
  return {
    providers,
    levels: list(json.levels).filter((level): level is string => typeof level === "string"),
    currentModel: str(current.model),
    currentReasoning: str(current.reasoning),
  };
}

export function parseLocalModelStatus(raw: unknown, fallbackModel = ""): LocalModelStatus {
  const json = asObject(raw);
  const stateRaw = str(json.state);
  const state: LocalModelState =
    stateRaw === "downloading" || stateRaw === "ready" || stateRaw === "error" ? stateRaw : "idle";
  const progress =
    typeof json.progress === "number" && Number.isFinite(json.progress) ? json.progress : null;
  return {
    state,
    progress,
    model: str(json.model, fallbackModel),
    error: str(json.error),
  };
}

export function parseVoiceModelsStatus(raw: unknown): VoiceModelsStatus {
  const json = asObject(raw);
  return {
    stt: parseLocalModelStatus(json.stt, "cohere-transcribe-2.0-nano"),
    tts: parseLocalModelStatus(json.tts, "phonon"),
  };
}

export function parseMemoryModelsStatus(raw: unknown): MemoryModelsStatus {
  const json = asObject(raw);
  return {
    embedder: parseLocalModelStatus(json.embedder, DEFAULT_EMBEDDING_MODEL),
    reranker: parseLocalModelStatus(json.reranker, DEFAULT_RERANKER_MODEL),
  };
}

export function parseInventory(raw: unknown): Inventory | null {
  const json = asObject(raw);
  if (!Array.isArray(json.mcp)) return null;
  function items(rows: unknown[]): Integration[] {
    return rows.map((row) => {
      const item = asObject(row);
      return {
        name: str(item.name),
        version: str(item.version),
        active: item.active === true,
        tools: list(item.tools).filter((name): name is string => typeof name === "string"),
      };
    }).filter((item) => item.name);
  }
  return { mcp: items(json.mcp), loading: json.loading === true };
}
