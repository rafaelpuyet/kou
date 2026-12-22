// Reranker: optional Jina/Cohere-style `/v1/rerank` client or an in-process ONNX
// Qwen3-Reranker; when absent or failing, retrieval keeps its fused order.
import {
  applyModelCache,
  fallBackLocalOnnxToCpu,
  isModelCached,
  localOnnxDeviceFor,
  type ModelProvider,
  modelNotice,
  purgeCorruptModelCache,
} from "../../local-runtime/model.js";
import { loadLocalRuntimeModule } from "../../local-runtime/runtime.js";
import { log } from "../../logger.js";
import { ModelSlot } from "../../local-runtime/model-ttl.js";

interface RerankResult {
  index: number;
  score: number;
}

export interface Reranker {
  readonly name: string;
  rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]>;
}

interface HttpRerankerOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
}

class HttpReranker implements Reranker {
  readonly name: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;

  constructor(opts: HttpRerankerOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.model = opts.model;
    this.apiKey = opts.apiKey ?? "";
    this.name = `http-rerank:${opts.model}`;
  }

  async rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
    const res = await fetch(`${this.baseUrl}/rerank`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey !== "" ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.model, query, documents, top_n: topN ?? documents.length }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`rerank HTTP ${res.status}: ${await res.text()}`);
    const json = (await res.json()) as { results?: Array<{ index: number; relevance_score?: number; score?: number }> };
    const results = json.results ?? [];
    return results.map((r) => ({ index: r.index, score: r.relevance_score ?? r.score ?? 0 }));
  }
}

interface RerankerConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  provider?: ModelProvider;
}

/** Answers "yes"/"no" per pair instead of a cross-encoder score, hence the causal-LM build. */
export const DEFAULT_RERANKER_MODEL = "onnx-community/Qwen3-Reranker-0.6B-ONNX";
// Measured cold download with dtype "q8": 1,230,774,427 B (1174 MiB).
export const DEFAULT_RERANKER_SIZE_MB = 1174;
/** `q8` matches the embedder's dtype; the q4 export is smaller but quantized harder. */
export const DEFAULT_RERANKER_DTYPE = "q8" as const;

/** Chunks are capped at 1300 chars; 512 tokens keeps prompt, query and most chunks whole. */
export const MAX_RERANK_TOKENS = 512;

export type RerankTokenizer = (
  texts: string[],
  options: { padding: true; truncation: true; max_length: number },
) => unknown;

/** Flat `[batch, seq, vocab]` logits of a causal LM. */
export interface RerankLogits {
  data: Float32Array;
  dims: number[];
  dispose?(): void;
}

export type RerankModel = (inputs: unknown) => Promise<{ logits: RerankLogits }>;

export interface RerankEncoder {
  tokenizer: RerankTokenizer;
  model: RerankModel;
  prompt(query: string, document: string): string;
  /** Token ids the model answers "yes" (relevant) and "no" with. */
  yesId: number;
  noId: number;
  dispose?(): unknown;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function disposeTensors(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  const dispose = (value as { dispose?: unknown }).dispose;
  if (typeof dispose === "function") {
    (dispose as () => void).call(value);
    return;
  }
  for (const item of Object.values(value as Record<string, unknown>)) disposeTensors(item);
}

export type RerankEncoderLoader = (
  model: string,
  sizeHintMb: number,
  onProgress?: (progress: number) => void,
) => Promise<RerankEncoder>;

const rerankerSlots = new Map<string, ModelSlot<RerankEncoder>>();

function slotFor(model: string): ModelSlot<RerankEncoder> {
  let slot = rerankerSlots.get(model);
  if (slot === undefined) {
    slot = new ModelSlot(`reranker:${model}`);
    rerankerSlots.set(model, slot);
  }
  return slot;
}

/** A user-pinned model keeps its own dtype: not every ONNX repo ships `model_quantized.onnx`. */
export function rerankerDtypeFor(model: string): typeof DEFAULT_RERANKER_DTYPE | undefined {
  return model === DEFAULT_RERANKER_MODEL ? DEFAULT_RERANKER_DTYPE : undefined;
}

/** Instruction and chat format from the Qwen3-Reranker model card, spelled out because
 * transformers.js 3.8.1 ignores the repo's chat template. */
const RERANK_INSTRUCTION =
  "Given a web search query, retrieve relevant passages that answer the query";
const PROMPT_PREFIX =
  '<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n';
const PROMPT_SUFFIX = "<|im_end|>\n<|im_start|>assistant\n";

/** P("yes") per row, from the last position: documents are scored one at a time. */
export function yesProbability(logits: RerankLogits, yesId: number, noId: number): number[] {
  const [batch = 0, seq = 0, vocab = 0] = logits.dims;
  const out: number[] = [];
  for (let row = 0; row < batch; row++) {
    const last = (row * seq + seq - 1) * vocab;
    const yes = logits.data[last + yesId] ?? 0;
    const no = logits.data[last + noId] ?? 0;
    out.push(1 / (1 + Math.exp(no - yes)));
  }
  return out;
}

async function loadRerankEncoder(
  model: string,
  sizeHintMb: number,
  onProgress?: (progress: number) => void,
): Promise<RerankEncoder> {
  const { AutoModelForCausalLM, AutoTokenizer, env } = await loadLocalRuntimeModule<
    typeof import("@huggingface/transformers")
  >("@huggingface/transformers");
  applyModelCache(env);
  await purgeCorruptModelCache(env.cacheDir, model);
  const notice = modelNotice(model, sizeHintMb, isModelCached(env.cacheDir, model), onProgress);
  const tokenizer = await AutoTokenizer.from_pretrained(model, {
    progress_callback: notice.progress_callback,
  });
  const loadModel = async (device: "auto" | "cpu") =>
    AutoModelForCausalLM.from_pretrained(model, {
      dtype: rerankerDtypeFor(model),
      device,
      progress_callback: notice.progress_callback,
    });
  const lane = `reranker:${model}`;
  const preferred = localOnnxDeviceFor(lane);
  let causal: Awaited<ReturnType<typeof loadModel>>;
  try {
    causal = await loadModel(preferred);
  } catch (err) {
    if (preferred === "cpu") throw err;
    const reason = err instanceof Error ? err.message : String(err);
    log.warn(`[memory] reranker ${model} failed on ${preferred} (${reason}): retrying on CPU`);
    fallBackLocalOnnxToCpu(lane);
    causal = await loadModel("cpu");
  }
  const [yesId = -1, noId = -1] = tokenizer.model.convert_tokens_to_ids(["yes", "no"]);
  if (yesId < 0 || noId < 0 || yesId === noId) {
    throw new Error(`reranker ${model} has no distinct "yes"/"no" answer tokens`);
  }
  return {
    tokenizer: (texts, options) => tokenizer(texts, options),
    model: (inputs) => causal(inputs),
    prompt: (query, document) =>
      `${PROMPT_PREFIX}<Instruct>: ${RERANK_INSTRUCTION}\n<Query>: ${query}\n<Document>: ${document}${PROMPT_SUFFIX}`,
    yesId,
    noId,
    dispose: () => causal.dispose(),
  };
}

/** Downloads and loads the reranker into the shared slot so the first search reuses it. */
export async function warmReranker(
  model: string = DEFAULT_RERANKER_MODEL,
  opts: { onProgress?: (progress: number) => void; load?: RerankEncoderLoader } = {},
): Promise<void> {
  const resolved = model.trim() || DEFAULT_RERANKER_MODEL;
  const sizeMb = resolved === DEFAULT_RERANKER_MODEL ? DEFAULT_RERANKER_SIZE_MB : 0;
  const load = opts.load ?? loadRerankEncoder;
  await slotFor(resolved).get(() => load(resolved, sizeMb, opts.onProgress));
}

export interface LocalRerankerOptions {
  model?: string;
  /** Test seam: replaces the real transformers.js loader. */
  load?: RerankEncoderLoader;
  /** Published download size, for the first-run log line. */
  sizeMb?: number;
}

/** Fetched on the first `rerank()` and evicts after idle TTL; construction never touches the network. */
export class LocalReranker implements Reranker {
  readonly name: string;
  private readonly model: string;
  private readonly load: RerankEncoderLoader;
  private readonly sizeMb: number;
  private readonly slot: ModelSlot<RerankEncoder>;

  constructor(opts: LocalRerankerOptions = {}) {
    this.model = opts.model?.trim() || DEFAULT_RERANKER_MODEL;
    this.load = opts.load ?? loadRerankEncoder;
    this.sizeMb =
      opts.sizeMb ?? (this.model === DEFAULT_RERANKER_MODEL ? DEFAULT_RERANKER_SIZE_MB : 0);
    this.name = `local-rerank:${this.model}`;
    this.slot =
      opts.load !== undefined ? new ModelSlot(`reranker:${this.model}`) : slotFor(this.model);
  }

  async rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
    if (documents.length === 0) return [];
    const lane = `reranker:${this.model}`;
    const release = this.slot.hold();
    try {
      const encoder = await this.slot.get(() => this.load(this.model, this.sizeMb));
      try {
        const scores: number[] = [];
        // One document per forward pass: `[batch, seq, vocab]` logits over Qwen's 151,936-token
        // vocabulary would ask ONNX for gigabytes at once (V8 aborts uncatchably), and padding moves
        // the scores (0.89 alone vs 0.43 left-padded). The vocabulary projection dominates compute.
        for (let i = 0; i < documents.length; i += 1) {
          const inputs = encoder.tokenizer([encoder.prompt(query, documents[i]!)], {
            padding: true,
            truncation: true,
            max_length: MAX_RERANK_TOKENS,
          });
          try {
            const { logits } = await encoder.model(inputs);
            try {
              scores.push(yesProbability(logits, encoder.yesId, encoder.noId)[0] ?? 0);
            } finally {
              logits.dispose?.();
            }
          } finally {
            disposeTensors(inputs);
          }
          if (i + 1 < documents.length) await yieldEventLoop();
        }
        const ranked = documents.map((_, index) => ({ index, score: scores[index] ?? 0 }));
        ranked.sort((a, b) => b.score - a.score);
        return topN !== undefined && topN >= 0 ? ranked.slice(0, topN) : ranked;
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

/** Builds a reranker from config, or null when the HTTP endpoint is incomplete. */
export function rerankerFromConfig(cfg: RerankerConfig): Reranker | null {
  const baseUrl = cfg.baseUrl.trim();
  const model = cfg.model.trim();
  const provider = cfg.provider ?? "auto";
  if (provider === "off") return null;
  if (provider === "local") return new LocalReranker({ model });
  if (provider === "http") {
    if (baseUrl === "") throw new Error('reranker.provider is "http" but reranker.baseUrl is empty');
    if (model === "") throw new Error('reranker.provider is "http" but reranker.model is empty');
    return new HttpReranker({ baseUrl, model, apiKey: cfg.apiKey });
  }
  if (baseUrl === "") return new LocalReranker({ model });
  if (model === "") return null;
  return new HttpReranker({ baseUrl, model, apiKey: cfg.apiKey });
}

/**
 * The reranker is an enhancement: a failure keeps the fused order and is not retried on
 * every search, so a broken GPU/CPU pipeline cannot stall or leak on repeated calls.
 */
export class ResilientReranker implements Reranker {
  readonly name: string;
  private readonly inner: Reranker;
  private retryAt = 0;

  constructor(inner: Reranker) {
    this.inner = inner;
    this.name = inner.name;
  }

  async rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
    if (Date.now() < this.retryAt) return [];
    try {
      return await this.inner.rerank(query, documents, topN);
    } catch (err) {
      this.retryAt = Date.now() + 5 * 60_000;
      const reason = err instanceof Error ? err.message : String(err);
      log.warn(`[memory] reranker ${this.name} unavailable (${reason}): keeping fused order for five minutes`);
      return [];
    }
  }
}

/** null = no reranker. */
export function resilientReranker(reranker: Reranker | null): Reranker | null {
  return reranker === null ? null : new ResilientReranker(reranker);
}

/** Stable handle for a reranker that can be swapped live or turned off. */
export class SwitchableReranker implements Reranker {
  private current: Reranker | null;

  constructor(initial: Reranker | null) {
    this.current = initial;
  }

  get name(): string {
    return this.current?.name ?? "off";
  }

  swap(next: Reranker | null): void {
    this.current = next;
  }

  rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
    return this.current === null ? Promise.resolve([]) : this.current.rerank(query, documents, topN);
  }
}
