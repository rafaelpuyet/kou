import { DEFAULT_EMBEDDING_MODEL, SwitchableEmbedder, embedderFromConfig, resilientEmbedder } from "../memory/search/embedder.js";
import { DEFAULT_RERANKER_MODEL, SwitchableReranker, rerankerFromConfig, resilientReranker } from "../memory/search/reranker.js";
import { MemoryProvisioner } from "../memory/search/provisioning.js";
import { log } from "../logger.js";
import { safeLane } from "./config.js";
import { readSearchChoice, writeSearchChoice } from "./settings/settings-store.js";
import type { SearchChoice } from "./settings/settings-store.js";
import type { AppBase } from "./app-bootstrap.js";

export function createMemorySubsystem({ config, dataDir, state, provisioningEnabled }: AppBase) {
  const embeddingsConfig = () => ({ ...config.embeddings, ...(state.searchChoice.embedder ?? {}) });
  const rerankerConfig = () => ({ ...config.reranker, ...(state.searchChoice.reranker ?? {}) });
  const localEmbedderModel = (): string => {
    const cfg = embeddingsConfig();
    if (cfg.provider === "http") return "";
    if (cfg.provider === "auto" && cfg.baseUrl.trim() !== "") return "";
    return cfg.model.trim() || DEFAULT_EMBEDDING_MODEL;
  };
  const localRerankerModel = (): string => {
    const cfg = rerankerConfig();
    if (cfg.provider === "off" || cfg.provider === "http") return "";
    if (cfg.provider === "auto" && cfg.baseUrl.trim() !== "") return "";
    return cfg.model.trim() || DEFAULT_RERANKER_MODEL;
  };
  const buildEmbedder = () =>
    resilientEmbedder(safeLane("embeddings", () => embedderFromConfig(embeddingsConfig())));
  const buildReranker = () =>
    resilientReranker(safeLane("reranker", () => rerankerFromConfig(rerankerConfig())));
  const memoryEmbedder = new SwitchableEmbedder(buildEmbedder());
  const memoryReranker = new SwitchableReranker(buildReranker());
  const memoryProvisioner = new MemoryProvisioner();

  const provision = (): void => {
    if (!provisioningEnabled) return;
    const embedderModel = localEmbedderModel();
    const rerankerModel = localRerankerModel();
    if (embedderModel !== "" || rerankerModel !== "") {
      memoryProvisioner.start(
        embedderModel === "" ? undefined : embedderModel,
        rerankerModel === "" ? undefined : rerankerModel,
      );
      log.info("[memory] local models provisioning started in the background");
    }
  };

  const settingsSnapshot = () => {
    const embedder = embeddingsConfig();
    const embedderProvider: "local" | "http" =
      embedder.provider === "http" || (embedder.provider === "auto" && embedder.baseUrl.trim() !== "")
        ? "http"
        : "local";
    const reranker = rerankerConfig();
    const rerankerProvider: "local" | "http" | "off" =
      reranker.provider === "off"
        ? "off"
        : reranker.provider === "http" ||
            (reranker.provider === "auto" && reranker.baseUrl.trim() !== "")
          ? "http"
          : "local";
    return {
      embedder: {
        provider: embedderProvider,
        baseUrl: embedder.baseUrl.trim(),
        model: embedder.model.trim(),
        hasKey: embedder.apiKey.trim() !== "",
      },
      reranker: {
        provider: rerankerProvider,
        baseUrl: reranker.baseUrl.trim(),
        model: reranker.model.trim(),
        hasKey: reranker.apiKey.trim() !== "",
      },
    };
  };

  const applyChoice = (patch: SearchChoice): void => {
    writeSearchChoice(dataDir, patch);
    state.searchChoice = readSearchChoice(dataDir);
    memoryEmbedder.swap(buildEmbedder());
    memoryReranker.swap(buildReranker());
    if (provisioningEnabled) {
      const embedderModel = localEmbedderModel();
      if (embedderModel !== "") void memoryProvisioner.ensureEmbedder(embedderModel);
      const rerankerModel = localRerankerModel();
      if (rerankerModel !== "") void memoryProvisioner.ensureReranker(rerankerModel);
    }
  };

  return {
    memoryEmbedder,
    memoryReranker,
    provision,
    snapshot: () => memoryProvisioner.snapshot(),
    prepare: (options: Parameters<MemoryProvisioner["prepare"]>[0]) => memoryProvisioner.prepare(options),
    settingsSnapshot,
    applyChoice,
  };
}

export type MemorySubsystem = ReturnType<typeof createMemorySubsystem>;
