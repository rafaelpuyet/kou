// Lazy-loaded pipelines with TTL: loaded on first use, evicted after idle time.
// Shared by embedder, reranker and STT — all of which hold large ONNX tensors in RAM.
import { log } from "../logger.js";

const DEFAULT_TTL_MS = 60_000;

function disposeLoaded(label: string, value: unknown): void {
  const dispose = (value as { dispose?: unknown } | null | undefined)?.dispose;
  if (typeof dispose !== "function") return;
  void Promise.resolve((dispose as () => unknown).call(value)).catch((err: unknown) => {
    log.warn(`[model-ttl] dispose failed for ${label}: ${err instanceof Error ? err.message : String(err)}`);
  });
}

/**
 * A cache slot that loads `T` on first access and evicts it after `ttlMs`
 * of inactivity. Every `get()` resets the timer. Eviction calls `dispose()` on
 * the loaded value when it exposes one, releasing native ONNX memory.
 */
export class ModelSlot<T> {
  private promise: Promise<T> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private holds = 0;
  private pendingEvict = false;
  private readonly ttlMs: number;
  private readonly label: string;

  constructor(label: string, ttlMs?: number) {
    this.label = label;
    this.ttlMs = ttlMs ?? DEFAULT_TTL_MS;
  }

  /** Returns the cached pipeline, loading it on first call. Resets the idle timer. */
  get(loader: () => Promise<T>): Promise<T> {
    if (this.promise !== undefined) {
      this.touch();
      return this.promise;
    }
    // The idle time starts once loaded: a first download can outlast the TTL.
    const release = this.hold();
    const loading = loader().catch((err: unknown) => {
      // Transient failure must not poison the slot: retry on the next call.
      this.promise = undefined;
      throw err;
    });
    this.promise = loading;
    void loading.then(release, release);
    return loading;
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
      if (this.holds === 0) {
        if (this.pendingEvict) {
          this.pendingEvict = false;
          this.evictNow();
        } else {
          this.touch();
        }
      }
    };
  }

  /** Evicts the cached pipeline now, or as soon as in-flight holders release it. */
  evict(): void {
    this.clearTimer();
    if (this.holds > 0) {
      this.pendingEvict = true;
      return;
    }
    this.evictNow();
  }

  private evictNow(): void {
    const pending = this.promise;
    if (pending === undefined) return;
    log.info(`[model-ttl] evicting ${this.label}`);
    this.promise = undefined;
    void pending.then(
      (value) => disposeLoaded(this.label, value),
      () => undefined,
    );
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
