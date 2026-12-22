// Embedder: OpenAI-compatible `/v1/embeddings` client (llama-server, Ollama, gateway…) or an
// in-process ONNX model via @huggingface/transformers.
import {
  applyModelCache,
  fallBackLocalOnnxToCpu,
  isModelCached,
  localOnnxDeviceFor,
  modelNotice,
  purgeCorruptModelCache,
} from "../../local-runtime/model.js";
import { loadLocalRuntimeModule } from "../../local-runtime/runtime.js";
import { log } from "../../logger.js";
import { ModelSlot } from "../../local-runtime/model-ttl.js";

export interface Embedder {
  readonly name: string;
  /** Also pins the endpoint, so two servers serving the same model never share vectors. */
  readonly identity: string;
  /** 0 until the first embed call. */
  dim(): number;
  readonly coolingDown?: boolean;
  embed(texts: string[]): Promise<Float32Array[]>;
}

interface HttpEmbedderOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  batchSize?: number;
}

class HttpEmbedder implements Embedder {
  readonly name: string;
  readonly identity: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly batchSize: number;
  private dimValue = 0;

  constructor(opts: HttpEmbedderOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.model = opts.model;
    this.apiKey = opts.apiKey ?? "";
    this.batchSize = Math.max(1, opts.batchSize ?? 64);
    this.name = `http:${opts.model}`;
    this.identity = `http:${opts.model}@${this.baseUrl}`;
  }

  dim(): number {
    return this.dimValue;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const vecs = await this.embedBatch(texts.slice(i, i + this.batchSize));
      out.push(...vecs);
    }
    return out;
  }

  private async embedBatch(batch: string[]): Promise<Float32Array[]> {
    let lastErr: unknown = new Error("embed: no attempts");
    for (let attempt = 0; attempt < 6; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 55_000);
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}/embeddings`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(this.apiKey !== "" ? { authorization: `Bearer ${this.apiKey}` } : {}),
          },
          body: JSON.stringify({ model: this.model, input: batch }),
          signal: ctrl.signal,
        });
      } catch (e) {
        clearTimeout(timer);
        lastErr = e;
        await new Promise((r) => setTimeout(r, Math.min(20_000, 1000 * 2 ** attempt)));
        continue;
      }
      clearTimeout(timer);
      if (res.ok) {
        const json = (await res.json()) as { data: Array<{ embedding: number[] }> };
        const out: Float32Array[] = [];
        for (const d of json.data) {
          const v = Float32Array.from(d.embedding);
          this.dimValue = v.length;
          out.push(v);
        }
        return out;
      }
      lastErr = new Error(`embed HTTP ${res.status}: ${await res.text()}`);
      if (res.status !== 429 && res.status < 500) throw lastErr;
      await new Promise((r) => setTimeout(r, Math.min(20_000, 1000 * 2 ** attempt)));
    }
    throw lastErr;
  }
}

interface EmbedderConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  provider?: "local" | "http" | "auto";
}

export const DEFAULT_EMBEDDING_MODEL = "onnx-community/Qwen3-Embedding-0.6B-ONNX";
// Measured cold download with dtype "q8": 624,962,765 B (596 MiB).
export const DEFAULT_EMBEDDING_SIZE_MB = 596;
/** `model_quantized.onnx` is 613 MB; the fp32 export is ~2.3 GB, hence the pinned q8. */
export const DEFAULT_EMBEDDING_DTYPE = "q8" as const;

export type FeatureExtractionPipeline = {
  (
    texts: string[],
    options: { pooling: "mean"; normalize: boolean },
  ): Promise<{ data: Float32Array; dims: number[] }>;
  dispose?(): unknown;
};

export type FeatureExtractionLoader = (
  model: string,
  sizeHintMb: number,
  onProgress?: (progress: number) => void,
  device?: "auto" | "cpu",
) => Promise<FeatureExtractionPipeline>;

/** A user-pinned model keeps its own dtype: not every ONNX repo ships `model_quantized.onnx`. */
export function embeddingDtypeFor(model: string): typeof DEFAULT_EMBEDDING_DTYPE | undefined {
  return model === DEFAULT_EMBEDDING_MODEL ? DEFAULT_EMBEDDING_DTYPE : undefined;
}

const embedderSlots = new Map<string, ModelSlot<FeatureExtractionPipeline>>();

function slotFor(model: string): ModelSlot<FeatureExtractionPipeline> {
  let slot = embedderSlots.get(model);
  if (slot === undefined) {
    slot = new ModelSlot(`embedder:${model}`);
    embedderSlots.set(model, slot);
  }
  return slot;
}

async function loadFeatureExtraction(
  model: string,
  sizeHintMb: number,
  onProgress?: (progress: number) => void,
  device?: "auto" | "cpu",
): Promise<FeatureExtractionPipeline> {
  const { pipeline, env } = await loadLocalRuntimeModule<typeof import("@huggingface/transformers")>(
    "@huggingface/transformers",
  );
  applyModelCache(env);
  await purgeCorruptModelCache(env.cacheDir, model);
  const notice = modelNotice(model, sizeHintMb, isModelCached(env.cacheDir, model), onProgress);
  const load = async (device: "auto" | "cpu"): Promise<FeatureExtractionPipeline> =>
    (await pipeline("feature-extraction", model, {
      dtype: embeddingDtypeFor(model),
      device,
      progress_callback: notice.progress_callback,
    })) as unknown as FeatureExtractionPipeline;
  const preferred = device ?? localOnnxDeviceFor(`embedder:${model}`);
  try {
    return await load(preferred);
  } catch (err) {
    if (preferred === "cpu") throw err;
    const reason = err instanceof Error ? err.message : String(err);
    log.warn(`[memory] embedder ${model} failed on ${preferred} (${reason}): retrying on CPU`);
    fallBackLocalOnnxToCpu(`embedder:${model}`);
    return load("cpu");
  }
}

/** Downloads and loads the embedder into the shared slot so the first search reuses it. */
export async function warmEmbedder(
  model: string = DEFAULT_EMBEDDING_MODEL,
  opts: { onProgress?: (progress: number) => void; load?: FeatureExtractionLoader } = {},
): Promise<void> {
  const resolved = model.trim() || DEFAULT_EMBEDDING_MODEL;
  const sizeMb = resolved === DEFAULT_EMBEDDING_MODEL ? DEFAULT_EMBEDDING_SIZE_MB : 0;
  const load = opts.load ?? loadFeatureExtraction;
  await slotFor(resolved).get(() => load(resolved, sizeMb, opts.onProgress));
}

export interface LocalEmbedderOptions {
  model?: string;
  /** Test seam: replaces the real transformers.js loader. */
  load?: FeatureExtractionLoader;
  /** Published download size, for the first-run log line. */
  sizeMb?: number;
  /** Texts per ONNX pass; large batches exhaust DirectML memory on long files. */
  batchSize?: number;
}

const LOCAL_EMBED_BATCH_SIZE = 4;
/** On CPU a pass is synchronous; 2 texts stay under the desktop health-check timeout. */
const LOCAL_EMBED_CPU_BATCH_SIZE = 2;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Downloads on first `embed()` and evicts after idle TTL; construction never touches the network. */
export class LocalEmbedder implements Embedder {
  readonly name: string;
  readonly identity: string;
  private readonly model: string;
  private readonly load: FeatureExtractionLoader;
  private readonly sizeMb: number;
  private readonly batchSize: number;
  private readonly slot: ModelSlot<FeatureExtractionPipeline>;
  private dimValue = 0;

  constructor(opts: LocalEmbedderOptions = {}) {
    this.model = opts.model?.trim() || DEFAULT_EMBEDDING_MODEL;
    this.load = opts.load ?? loadFeatureExtraction;
    this.sizeMb =
      opts.sizeMb ?? (this.model === DEFAULT_EMBEDDING_MODEL ? DEFAULT_EMBEDDING_SIZE_MB : 0);
    this.batchSize = Math.max(1, opts.batchSize ?? LOCAL_EMBED_BATCH_SIZE);
    this.name = `local:${this.model}`;
    this.identity = `local:${this.model}`;
    this.slot =
      opts.load !== undefined ? new ModelSlot(`embedder:${this.model}`) : slotFor(this.model);
  }

  dim(): number {
    return this.dimValue;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const lane = `embedder:${this.model}`;
    const device = localOnnxDeviceFor(lane);
    const batchSize =
      device === "cpu" ? Math.min(this.batchSize, LOCAL_EMBED_CPU_BATCH_SIZE) : this.batchSize;
    const release = this.slot.hold();
    try {
      const extract = await this.slot.get(() => this.load(this.model, this.sizeMb, undefined, device));
      try {
        const vectors: Float32Array[] = [];
        for (let start = 0; start < texts.length; start += batchSize) {
          const batch = texts.slice(start, start + batchSize);
          const out = await extract(batch, { pooling: "mean", normalize: true });
          const dim = out.dims[out.dims.length - 1] ?? 0;
          if (dim <= 0) throw new Error(`local embedder ${this.model} returned an empty tensor`);
          this.dimValue = dim;
          for (let i = 0; i < batch.length; i += 1) {
            vectors.push(out.data.slice(i * dim, (i + 1) * dim));
          }
          if (start + batchSize < texts.length) await yieldEventLoop();
        }
        return vectors;
      } catch (err) {
        fallBackLocalOnnxToCpu(lane);
        this.slot.evict();
        throw err;
      }
    } finally {
      release();
    }
  }
}

/** Builds an embedder from config, or null when the HTTP endpoint is incomplete. */
export function embedderFromConfig(cfg: EmbedderConfig): Embedder | null {
  const baseUrl = cfg.baseUrl.trim();
  const model = cfg.model.trim();
  const provider = cfg.provider ?? "auto";
  if (provider === "local") return new LocalEmbedder({ model });
  if (provider === "http") {
    if (baseUrl === "") throw new Error('embeddings.provider is "http" but embeddings.baseUrl is empty');
    if (model === "") throw new Error('embeddings.provider is "http" but embeddings.model is empty');
    return new HttpEmbedder({ baseUrl, model, apiKey: cfg.apiKey });
  }
  if (baseUrl === "") return new LocalEmbedder({ model });
  if (model === "") return null;
  return new HttpEmbedder({ baseUrl, model, apiKey: cfg.apiKey });
}

/**
 * The semantic lane is an enhancement, never a single point of failure: a search that cannot
 * embed still returns its FTS5 hits, and a failed model is not re-attempted on every call.
 * `embed()` then returns no vectors: `index-store` stores `null`, `retrieve` skips the lane.
 */
export class ResilientEmbedder implements Embedder {
  readonly name: string;
  readonly identity: string;
  private readonly inner: Embedder;
  private retryAt = 0;

  get coolingDown(): boolean {
    return Date.now() < this.retryAt;
  }

  constructor(inner: Embedder) {
    this.inner = inner;
    this.name = inner.name;
    this.identity = inner.identity;
  }

  dim(): number {
    return this.coolingDown ? 0 : this.inner.dim();
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (this.coolingDown) return [];
    try {
      return await this.inner.embed(texts);
    } catch (err) {
      this.retryAt = Date.now() + 5 * 60_000;
      const reason = err instanceof Error ? err.message : String(err);
      log.warn(`[memory] embedder ${this.name} unavailable (${reason}): keyword-only for five minutes`);
      return [];
    }
  }
}

/** null = keyword-only mode. */
export function resilientEmbedder(embedder: Embedder | null): Embedder | null {
  return embedder === null ? null : new ResilientEmbedder(embedder);
}

/** Stable handle for an embedder that can be swapped live (provider or model change). */
export class SwitchableEmbedder implements Embedder {
  private current: Embedder | null;

  constructor(initial: Embedder | null) {
    this.current = initial;
  }

  get name(): string {
    return this.current?.name ?? "off";
  }

  get identity(): string {
    return this.current?.identity ?? "";
  }

  get coolingDown(): boolean {
    return this.current?.coolingDown ?? false;
  }

  dim(): number {
    return this.current?.dim() ?? 0;
  }

  swap(next: Embedder | null): void {
    this.current = next;
  }

  embed(texts: string[]): Promise<Float32Array[]> {
    return this.current === null ? Promise.resolve([]) : this.current.embed(texts);
  }
}
