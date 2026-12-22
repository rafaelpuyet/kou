// Lazy-loaded pipelines with TTL: loaded on first use, evicted after idle time.
// Shared by embedder, reranker and STT — all of which hold large ONNX tensors in RAM.
import { log } from "./logger.js";

const DEFAULT_TTL_MS = 60_000;

/**
 * A cache slot that loads `T` on first access and evicts it after `ttlMs`
 * of inactivity. Every `get()` resets the timer. The eviction only drops the
 * JS reference — ONNX Runtime frees the native buffers on GC.
 */
export class ModelSlot<T> {
  private promise: Promise<T> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private holds = 0;
  private readonly ttlMs: number;
  private readonly label: string;

  constructor(label: string, ttlMs?: number) {
    this.label = label;
    this.ttlMs = ttlMs ?? DEFAULT_TTL_MS;
  }

  /** Returns the cached pipeline, loading it on first call. Resets the idle timer. */
  get(loader: () => Promise<T>): Promise<T> {
    this.touch();
    this.promise ??= loader().catch((err: unknown) => {
      // Transient failure must not poison the slot: retry on the next call.
      this.promise = undefined;
      throw err;
    });
    return this.promise;
  }

  /** Keeps the cached pipeline loaded until the returned release is called. */
  hold(): () => void {
    this.holds += 1;
    this.clearTimer();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds -= 1;
      if (this.holds === 0) this.touch();
    };
  }

  /** Immediately evicts the cached pipeline without waiting for TTL. */
  evict(): void {
    this.clearTimer();
    if (this.promise !== undefined) {
      log.info(`[model-ttl] evicting ${this.label}`);
      this.promise = undefined;
    }
  }

  /** True when a pipeline is loaded (or loading). */
  get loaded(): boolean {
    return this.promise !== undefined;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private touch(): void {
    this.clearTimer();
    if (this.holds > 0) return;
    if (this.ttlMs > 0) {
      this.timer = setTimeout(() => this.evict(), this.ttlMs);
      // Node keeps the process alive for active timers; unref so it doesn't.
      if (typeof this.timer === "object" && "unref" in this.timer) {
        this.timer.unref();
      }
    }
  }
}
