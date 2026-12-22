// Background provisioning state for the local semantic search models: progress, errors,
// retries and non-blocking preparation.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryProvisioner } from "./provisioning.js";
import { DEFAULT_EMBEDDING_MODEL } from "./embedder.js";
import { DEFAULT_RERANKER_MODEL } from "./reranker.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("MemoryProvisioner", () => {
  it("tracks progress, clamps it, records errors and retries the same model", async () => {
    const gate = deferred<void>();
    let report: ((progress: number) => void) | undefined;
    let attempts = 0;
    const provisioner = new MemoryProvisioner({
      warmEmbedder: async (_model, onProgress) => {
        attempts += 1;
        if (attempts === 1) throw new Error("network down");
        report = onProgress;
        await gate.promise;
      },
      warmReranker: async () => undefined,
    });
    await provisioner.ensureEmbedder();
    assert.deepEqual(provisioner.snapshot().embedder, { state: "error", progress: null, model: DEFAULT_EMBEDDING_MODEL, error: "network down" });
    const task = provisioner.ensureEmbedder();
    assert.deepEqual(provisioner.snapshot().embedder, { state: "downloading", progress: 0, model: DEFAULT_EMBEDDING_MODEL });
    report?.(0.42);
    assert.equal(provisioner.snapshot().embedder.progress, 0.42);
    report?.(2);
    assert.equal(provisioner.snapshot().embedder.progress, 1, "progress is clamped");
    gate.resolve();
    await task;
    assert.deepEqual(provisioner.snapshot().embedder, { state: "ready", progress: 1, model: DEFAULT_EMBEDDING_MODEL });
  });

  it("tracks the reranker independently and remembers a switched model", async () => {
    const gate = deferred<void>();
    const provisioner = new MemoryProvisioner({
      warmEmbedder: async () => undefined,
      warmReranker: async () => { await gate.promise; },
    });
    const task = provisioner.ensureReranker("custom/reranker");
    assert.deepEqual(provisioner.snapshot().reranker, { state: "downloading", progress: 0, model: "custom/reranker" });
    gate.resolve();
    await task;
    assert.equal(provisioner.snapshot().reranker.state, "ready");
    assert.equal(provisioner.statusForReranker(DEFAULT_RERANKER_MODEL).state, "idle");
  });

  it("prepare triggers only what was requested, defaults both, and returns the current status", async () => {
    const loaded: string[] = [];
    const deps = {
      warmEmbedder: async (model: string) => { loaded.push(`embedder:${model}`); },
      warmReranker: async (model: string) => { loaded.push(`reranker:${model}`); },
    };
    const provisioner = new MemoryProvisioner(deps);
    const status = provisioner.prepare({ embedderModel: "custom/embedder" });
    assert.deepEqual([status.embedder.state, status.embedder.model, status.reranker.state], ["downloading", "custom/embedder", "idle"]);
    await tick();
    assert.deepEqual(loaded, ["embedder:custom/embedder"]);
    provisioner.prepare({ reranker: true });
    await tick();
    assert.deepEqual(loaded, ["embedder:custom/embedder", `reranker:${DEFAULT_RERANKER_MODEL}`]);
    loaded.length = 0;
    provisioner.prepare({ reranker: false });
    await tick();
    assert.deepEqual(loaded, []);
    provisioner.prepare();
    await tick();
    assert.deepEqual(loaded, [`embedder:${DEFAULT_EMBEDDING_MODEL}`], "defaults load what is not ready yet");
    loaded.length = 0;
    new MemoryProvisioner(deps).prepare();
    await tick();
    assert.deepEqual(loaded.sort(), [`embedder:${DEFAULT_EMBEDDING_MODEL}`, `reranker:${DEFAULT_RERANKER_MODEL}`]);
  });

  it("marks cached startup models ready without loading and warms only missing ones", async () => {
    const loaded: string[] = [];
    const provisioner = new MemoryProvisioner({
      warmEmbedder: async (model) => { loaded.push(`embedder:${model}`); },
      warmReranker: async (model) => { loaded.push(`reranker:${model}`); },
      isCached: (_kind, model) => model === "cached/embedder",
    });
    provisioner.start("cached/embedder", "missing/reranker");
    assert.deepEqual(provisioner.statusForEmbedder(), { state: "ready", progress: 1, model: "cached/embedder" });
    await tick();
    assert.deepEqual(loaded, ["reranker:missing/reranker"]);
    assert.equal(provisioner.statusForReranker().state, "ready");
    loaded.length = 0;
    const prepared = provisioner.prepare({ embedderModel: "cached/embedder", reranker: false });
    await tick();
    assert.equal(prepared.embedder.state, "ready");
    assert.deepEqual(loaded, [], "preparing an already-ready cached model does not load it");
  });

  it("never touches the network in tests without injected dependencies", async () => {
    const provisioner = new MemoryProvisioner();
    await provisioner.ensureEmbedder();
    assert.match(provisioner.snapshot().embedder.error ?? "", /disabled in tests/);
    await provisioner.ensureReranker();
    assert.match(provisioner.snapshot().reranker.error ?? "", /disabled in tests/);
  });
});
