// Pure state and patch helpers for semantic search settings: local or external embedding
// endpoint (always on) and local, external or disabled reranker.
import type { ServerSettings } from "../../api/models";
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL } from "../../api/models";

export const MEMORY_PROVIDERS = ["local", "http"] as const;
export const EMBEDDING_SIZE_LABEL = "596 MB";
export const RERANKER_SIZE_LABEL = "1.2 GB";
export const EMBEDDING_MODEL_PLACEHOLDER = "text-embedding-3-small";
export const RERANKER_MODEL_PLACEHOLDER = "rerank-1";
export const MEMORY_BASE_URL_PLACEHOLDER = "https://api.example.com/v1";

export interface MemoryDraft {
  embedderProvider: "local" | "http";
  embedderBaseUrl: string;
  embedderModel: string;
  embedderApiKey: string;
  embedderHasKey: boolean;
  embedderClearKey: boolean;
  rerankerEnabled: boolean;
  rerankerProvider: "local" | "http";
  rerankerBaseUrl: string;
  rerankerModel: string;
  rerankerApiKey: string;
  rerankerHasKey: boolean;
  rerankerClearKey: boolean;
}

export const DEFAULT_MEMORY_DRAFT: MemoryDraft = {
  embedderProvider: "local",
  embedderBaseUrl: "",
  embedderModel: "",
  embedderApiKey: "",
  embedderHasKey: false,
  embedderClearKey: false,
  rerankerEnabled: true,
  rerankerProvider: "local",
  rerankerBaseUrl: "",
  rerankerModel: "",
  rerankerApiKey: "",
  rerankerHasKey: false,
  rerankerClearKey: false,
};

export function draftFromMemorySettings(settings: ServerSettings): MemoryDraft {
  const { embedder, reranker } = settings.memory;
  const embedderProvider = embedder.provider === "http" ? "http" : "local";
  const rerankerEnabled = reranker.provider !== "off";
  const rerankerProvider = reranker.provider === "http" ? "http" : "local";
  return {
    embedderProvider,
    embedderBaseUrl: embedderProvider === "http" ? embedder.baseUrl : "",
    embedderModel: embedderProvider === "http" ? embedder.model : "",
    embedderApiKey: "",
    embedderHasKey: embedder.hasKey,
    embedderClearKey: false,
    rerankerEnabled,
    rerankerProvider,
    rerankerBaseUrl: rerankerProvider === "local" && rerankerEnabled ? "" : reranker.baseUrl,
    rerankerModel: rerankerProvider === "local" && rerankerEnabled ? "" : reranker.model,
    rerankerApiKey: "",
    rerankerHasKey: reranker.hasKey,
    rerankerClearKey: false,
  };
}

export type MemoryValidationKey =
  | "settings.memoryEmbedderUrlRequired"
  | "settings.memoryEmbedderModelRequired"
  | "settings.memoryRerankerUrlRequired"
  | "settings.memoryRerankerModelRequired";

export function validateMemoryDraft(draft: MemoryDraft): MemoryValidationKey | null {
  if (draft.embedderProvider === "http") {
    if (draft.embedderBaseUrl.trim() === "") return "settings.memoryEmbedderUrlRequired";
    if (draft.embedderModel.trim() === "") return "settings.memoryEmbedderModelRequired";
  }
  if (draft.rerankerEnabled && draft.rerankerProvider === "http") {
    if (draft.rerankerBaseUrl.trim() === "") return "settings.memoryRerankerUrlRequired";
    if (draft.rerankerModel.trim() === "") return "settings.memoryRerankerModelRequired";
  }
  return null;
}

export interface MemoryPatch {
  memory?: {
    embedder?: {
      provider?: "local" | "http";
      baseUrl?: string;
      model?: string;
      apiKey?: string;
    };
    reranker?: {
      provider?: "local" | "http" | "off";
      baseUrl?: string;
      model?: string;
      apiKey?: string;
    };
  };
}

export function memoryPatchFromDraft(draft: MemoryDraft): MemoryPatch {
  const embedder: NonNullable<NonNullable<MemoryPatch["memory"]>["embedder"]> = {
    provider: draft.embedderProvider,
    baseUrl: draft.embedderProvider === "http" ? draft.embedderBaseUrl.trim() : "",
    model: draft.embedderProvider === "http" ? draft.embedderModel.trim() : "",
  };
  if (draft.embedderClearKey) embedder.apiKey = "";
  else if (draft.embedderApiKey.trim() !== "") embedder.apiKey = draft.embedderApiKey.trim();

  const rerankerLocal = draft.rerankerEnabled && draft.rerankerProvider === "local";
  const reranker: NonNullable<NonNullable<MemoryPatch["memory"]>["reranker"]> = {
    provider: draft.rerankerEnabled ? draft.rerankerProvider : "off",
    baseUrl: rerankerLocal ? "" : draft.rerankerBaseUrl.trim(),
    model: rerankerLocal ? "" : draft.rerankerModel.trim(),
  };
  if (draft.rerankerClearKey) reranker.apiKey = "";
  else if (draft.rerankerApiKey.trim() !== "") reranker.apiKey = draft.rerankerApiKey.trim();

  return { memory: { embedder, reranker } };
}

export function memoryDirty(draft: MemoryDraft, settings: ServerSettings): boolean {
  const base = draftFromMemorySettings(settings);
  return (
    draft.embedderProvider !== base.embedderProvider ||
    draft.embedderBaseUrl.trim() !== base.embedderBaseUrl.trim() ||
    draft.embedderModel.trim() !== base.embedderModel.trim() ||
    draft.embedderApiKey.trim() !== "" ||
    draft.embedderClearKey ||
    draft.rerankerEnabled !== base.rerankerEnabled ||
    draft.rerankerProvider !== base.rerankerProvider ||
    draft.rerankerBaseUrl.trim() !== base.rerankerBaseUrl.trim() ||
    draft.rerankerModel.trim() !== base.rerankerModel.trim() ||
    draft.rerankerApiKey.trim() !== "" ||
    draft.rerankerClearKey
  );
}

export interface MemoryPrepareOptions {
  embedderModel?: string;
  rerankerModel?: string;
  reranker?: boolean;
}

export function memoryNeedsLocal(draft: MemoryDraft): { embedder: boolean; reranker: boolean } {
  return {
    embedder: draft.embedderProvider === "local",
    reranker: draft.rerankerEnabled && draft.rerankerProvider === "local",
  };
}

export function prepareOptionsForMemoryDraft(draft: MemoryDraft): MemoryPrepareOptions {
  const readiness = memoryNeedsLocal(draft);
  const options: MemoryPrepareOptions = {};
  if (readiness.embedder) options.embedderModel = DEFAULT_EMBEDDING_MODEL;
  if (readiness.reranker) options.rerankerModel = DEFAULT_RERANKER_MODEL;
  return options;
}
