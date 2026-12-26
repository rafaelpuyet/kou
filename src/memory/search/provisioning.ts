// Background provisioning for the local semantic search models: the default Qwen3
// embedder and reranker. Nothing blocks server startup and nothing touches the network
// in tests (injected seams or NODE_TEST_CONTEXT guard).
import { downloadInOrder } from "../../local-runtime/downloads.js";
import { getModelCacheDir, isModelCached, type LocalModelStatus } from "../../local-runtime/model.js";
import { DEFAULT_EMBEDDING_MODEL, warmEmbedder } from "./embedder.js";
import { DEFAULT_RERANKER_MODEL, warmReranker } from "./reranker.js";

export interface MemoryModelsStatus {
  embedder: LocalModelStatus;
  reranker: LocalModelStatus;
}

export interface MemoryProvisionerDeps {
  warmEmbedder?: (model: string, onProgress: (progress: number) => void) => Promise<unknown>;
  warmReranker?: (model: string, onProgress: (progress: number) => void) => Promise<unknown>;
  isCached?: (kind: ModelKind, model: string) => boolean;
}

export interface MemoryPrepareOptions {
  embedderModel?: string;
  rerankerModel?: string;
  reranker?: boolean;
}

function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

export function resolveLocalEmbedderModel(model?: string): string {
  return model?.trim() || DEFAULT_EMBEDDING_MODEL;
}

export function resolveLocalRerankerModel(model?: string): string {
  return model?.trim() || DEFAULT_RERANKER_MODEL;
}

type ModelKind = "embedder" | "reranker";
/** `ordered` waits for its turn among the automatic downloads. */
type EnsureOptions = { select?: boolean; ordered?: boolean };

export class MemoryProvisioner {
  private readonly statuses = new Map<string, LocalModelStatus>();
  private readonly inflight = new Map<string, Promise<void>>();
  private currentEmbedderModel = DEFAULT_EMBEDDING_MODEL;
  private currentRerankerModel = DEFAULT_RERANKER_MODEL;

  constructor(private readonly deps: MemoryProvisionerDeps = {}) {}

  private runLoad(
    kind: ModelKind,
    model: string,
    onProgress: (progress: number) => void,
  ): Promise<unknown> {
    const injected = kind === "embedder" ? this.deps.warmEmbedder : this.deps.warmReranker;
    if (injected !== undefined) return injected(model, onProgress);
    if (process.env["NODE_TEST_CONTEXT"] !== undefined) {
      return Promise.reject(new Error("local model provisioning is disabled in tests"));
    }
    return kind === "embedder"
      ? warmEmbedder(model, { onProgress })
      : warmReranker(model, { onProgress });
  }

  private cachedOnDisk(kind: ModelKind, model: string): boolean {
    if (this.deps.isCached !== undefined) return this.deps.isCached(kind, model);
    return isModelCached(getModelCacheDir(), model);
  }

  /** Startup provisioning: cached models are already ready, missing ones download in the background. */
  start(embedderModel?: string, rerankerModel?: string): void {
    for (const [kind, model] of [
      ["embedder", embedderModel],
      ["reranker", rerankerModel],
    ] as const) {
      if (model === undefined || model.trim() === "") continue;
      const resolved =
        kind === "embedder" ? resolveLocalEmbedderModel(model) : resolveLocalRerankerModel(model);
      if (kind === "embedder") this.currentEmbedderModel = resolved;
      else this.currentRerankerModel = resolved;
      const key = `${kind}:${resolved}`;
      if (this.inflight.has(key)) continue;
      if (this.statuses.get(key)?.state === "ready") continue;
      if (this.cachedOnDisk(kind, resolved)) {
        this.statuses.set(key, { state: "ready", progress: 1, model: resolved });
        continue;
      }
      void (kind === "embedder"
        ? this.ensureEmbedder(resolved, { ordered: true })
        : this.ensureReranker(resolved, { ordered: true }));
    }
  }

  private ensure(kind: ModelKind, model: string, { select = true, ordered = false }: EnsureOptions): Promise<void> {
    const resolved =
      kind === "embedder" ? resolveLocalEmbedderModel(model) : resolveLocalRerankerModel(model);
    if (select) {
      if (kind === "embedder") this.currentEmbedderModel = resolved;
      else this.currentRerankerModel = resolved;
    }
    const key = `${kind}:${resolved}`;
    const existing = this.inflight.get(key);
    if (existing !== undefined) return existing;
    const status = this.statuses.get(key);
    if (status?.state === "ready") return Promise.resolve();
    const downloading: LocalModelStatus = { state: "downloading", progress: 0, model: resolved };
    this.statuses.set(key, ordered ? { ...downloading, queued: true } : downloading);
    const load = (alive?: () => void): Promise<unknown> => {
      this.statuses.set(key, downloading);
      return this.runLoad(kind, resolved, (progress) => {
        alive?.();
        const current = this.statuses.get(key);
        if (current?.state !== "downloading") return;
        const clamped = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
        this.statuses.set(key, { ...current, progress: clamped });
      });
    };
    const task = (async () => {
      try {
        await (ordered ? downloadInOrder(kind, load) : load());
        this.statuses.set(key, { state: "ready", progress: 1, model: resolved });
      } catch (err) {
        this.statuses.set(key, {
          state: "error",
          progress: null,
          model: resolved,
          error: errorMessage(err),
        });
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, task);
    return task;
  }

  ensureEmbedder(model: string = DEFAULT_EMBEDDING_MODEL, opts: EnsureOptions = {}): Promise<void> {
    return this.ensure("embedder", model, opts);
  }

  ensureReranker(model: string = DEFAULT_RERANKER_MODEL, opts: EnsureOptions = {}): Promise<void> {
    return this.ensure("reranker", model, opts);
  }

  statusForEmbedder(model?: string): LocalModelStatus {
    const requested = resolveLocalEmbedderModel(model ?? this.currentEmbedderModel);
    const status = this.statuses.get(`embedder:${requested}`);
    return status !== undefined
      ? { ...status }
      : { state: "idle", progress: null, model: requested };
  }

  statusForReranker(model?: string): LocalModelStatus {
    const requested = resolveLocalRerankerModel(model ?? this.currentRerankerModel);
    const status = this.statuses.get(`reranker:${requested}`);
    return status !== undefined
      ? { ...status }
      : { state: "idle", progress: null, model: requested };
  }

  snapshot(): MemoryModelsStatus {
    return { embedder: this.statusForEmbedder(), reranker: this.statusForReranker() };
  }

  /** Triggers the requested local downloads (non-blocking) and returns the current status. */
  prepare(opts: MemoryPrepareOptions = {}): MemoryModelsStatus {
    const embedderModel =
      typeof opts.embedderModel === "string" && opts.embedderModel.trim() !== ""
        ? opts.embedderModel
        : undefined;
    const rerankerModel =
      typeof opts.rerankerModel === "string" && opts.rerankerModel.trim() !== ""
        ? opts.rerankerModel
        : undefined;
    const ordered = { ordered: true };
    if (embedderModel !== undefined) void this.ensureEmbedder(embedderModel, ordered);
    if (rerankerModel !== undefined) void this.ensureReranker(rerankerModel, ordered);
    if (opts.reranker === true) void this.ensureReranker(rerankerModel ?? DEFAULT_RERANKER_MODEL, ordered);
    if (embedderModel === undefined && rerankerModel === undefined && opts.reranker === undefined) {
      void this.ensureEmbedder(DEFAULT_EMBEDDING_MODEL, ordered);
      void this.ensureReranker(DEFAULT_RERANKER_MODEL, ordered);
    }
    return this.snapshot();
  }
}
