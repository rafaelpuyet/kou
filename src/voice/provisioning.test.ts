// Background provisioning state for local voice models: progress, errors, retries and
// non-blocking startup.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryProvisioner } from "../memory/search/provisioning.js";
import { VoiceProvisioner } from "./provisioning.js";
import { COHERE_BIG_MODEL, COHERE_NANO_MODEL } from "./cohere-local.js";
import { DEFAULT_STT_MODEL } from "./transcribe.js";
import { DEFAULT_EMBEDDING_MODEL } from "../memory/search/embedder.js";
import { DEFAULT_RERANKER_MODEL } from "../memory/search/reranker.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("VoiceProvisioner", () => {
  it("tracks STT progress from downloading to ready and remembers the selected model", async () => {
    const gate = deferred<void>();
    let report: ((progress: number) => void) | undefined;
    const provisioner = new VoiceProvisioner("data", {
      loadStt: async (_model, onProgress) => { report = onProgress; await gate.promise; },
      warmTts: async () => undefined,
    });
    assert.deepEqual(provisioner.snapshot().stt, { state: "idle", progress: null, model: DEFAULT_STT_MODEL });
    const task = provisioner.ensureStt(COHERE_BIG_MODEL);
    assert.deepEqual(provisioner.snapshot().stt, { state: "downloading", progress: 0, model: COHERE_BIG_MODEL });
    report?.(0.42);
    assert.equal(provisioner.snapshot().stt.progress, 0.42);
    gate.resolve();
    await task;
    assert.deepEqual(provisioner.snapshot().stt, { state: "ready", progress: 1, model: COHERE_BIG_MODEL });
    assert.equal(provisioner.statusForStt(DEFAULT_STT_MODEL).state, "idle");
    assert.equal(provisioner.statusForStt("Xenova/whisper-small").model, COHERE_NANO_MODEL);
  });

  it("records errors and retries the same model", async () => {
    let attempts = 0;
    const provisioner = new VoiceProvisioner("data", {
      loadStt: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("network down");
      },
      warmTts: async () => undefined,
    });
    await provisioner.ensureStt(COHERE_BIG_MODEL);
    assert.deepEqual(provisioner.snapshot().stt, { state: "error", progress: null, model: COHERE_BIG_MODEL, error: "network down" });
    await provisioner.ensureStt(COHERE_BIG_MODEL);
    assert.equal(provisioner.snapshot().stt.state, "ready");
    assert.equal(attempts, 2);
  });

  it("tracks the local voice download with indeterminate progress and errors", async () => {
    const gate = deferred<void>();
    const provisioner = new VoiceProvisioner("data", {
      loadStt: async () => undefined,
      warmTts: async () => { await gate.promise; },
    });
    const task = provisioner.ensureTts();
    assert.deepEqual(provisioner.snapshot().tts, { state: "downloading", progress: null, model: "phonon" });
    gate.resolve();
    await task;
    assert.deepEqual(provisioner.snapshot().tts, { state: "ready", progress: null, model: "phonon" });

    const failing = new VoiceProvisioner("data", {
      loadStt: async () => undefined,
      warmTts: async () => { throw new Error("no assets"); },
    });
    await failing.ensureTts();
    assert.deepEqual(failing.snapshot().tts, { state: "error", progress: null, model: "phonon", error: "no assets" });
  });

  it("provisions the language and voice currently selected and skips an already-ready target", async () => {
    let target = { language: "en", voice: "" };
    const warmed: Array<{ language: string; voice: string }> = [];
    const provisioner = new VoiceProvisioner("data", {
      loadStt: async () => undefined,
      warmTts: async (next) => { warmed.push(next); },
      isTtsCached: () => false,
      ttsTarget: () => target,
    });
    await provisioner.ensureTts();
    target = { language: "es", voice: "Noa" };
    await provisioner.ensureTts();
    await provisioner.ensureTts();
    assert.deepEqual(warmed, [{ language: "en", voice: "" }, { language: "es", voice: "Noa" }]);
  });

  it("starts default and selected models plus Phonon without blocking and prepares only what is requested", async () => {
    const loaded: string[] = [];
    let tts = 0;
    const provisioner = new VoiceProvisioner("data", {
      loadStt: async (model) => { loaded.push(model); },
      warmTts: async () => { tts += 1; },
      isSttCached: () => false,
      isTtsCached: () => false,
    });
    provisioner.start({ sttModel: COHERE_BIG_MODEL });
    await tick();
    assert.deepEqual(loaded.sort(), [COHERE_BIG_MODEL, COHERE_NANO_MODEL]);
    assert.deepEqual(
      [tts, provisioner.snapshot().stt.model, provisioner.snapshot().stt.state, provisioner.snapshot().tts.state],
      [1, COHERE_BIG_MODEL, "ready", "ready"],
    );

    const requested: string[] = [];
    let preparedTts = 0;
    const prepared = new VoiceProvisioner("data", {
      loadStt: async (model) => { requested.push(model); },
      warmTts: async () => { preparedTts += 1; },
    });
    const status = prepared.prepare({ sttModel: COHERE_BIG_MODEL });
    assert.deepEqual([status.stt.state, status.stt.model, status.tts.state], ["downloading", COHERE_BIG_MODEL, "idle"]);
    await tick();
    assert.deepEqual([requested, preparedTts], [[COHERE_BIG_MODEL], 0]);
    prepared.prepare({ tts: true });
    await tick();
    prepared.prepare({ tts: false });
    await tick();
    assert.equal(preparedTts, 1);
  });

  it("downloads by itself in order, one at a time, without holding back what the person asks for", async () => {
    const started: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    const load = (name: string) => async () => {
      const gate = deferred<void>();
      gates.set(name, gate);
      started.push(name);
      await gate.promise;
      if (name === "tts") throw new Error("network down");
    };
    const memory = new MemoryProvisioner({ warmEmbedder: load("embedder"), warmReranker: load("reranker"), isCached: () => false });
    const voice = new VoiceProvisioner("data", {
      loadStt: (model) => load(model === COHERE_BIG_MODEL ? "chosen" : "stt")(), warmTts: load("tts"),
      isSttCached: () => false, isTtsCached: () => false,
    });
    memory.start(DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL);
    voice.start();
    await tick();
    assert.deepEqual(started, ["tts"]);
    assert.deepEqual([voice.snapshot().tts.queued, voice.snapshot().stt.queued], [undefined, true]);
    void voice.ensureStt(COHERE_BIG_MODEL);
    assert.deepEqual(started, ["tts", "chosen"], "a model picked in Settings does not wait");
    for (const name of ["tts", "stt", "embedder", "reranker"]) {
      gates.get(name)!.resolve();
      await tick();
    }
    assert.deepEqual(started, ["tts", "chosen", "stt", "embedder", "reranker"], "a failed download does not stop the rest");
    assert.deepEqual([voice.snapshot().tts.state, memory.snapshot().reranker.state], ["error", "ready"]);
    gates.get("chosen")!.resolve();
  });

  it("marks cached startup models ready without loading and warms only missing ones", async () => {
    const loaded: string[] = [];
    let ttsLoads = 0;
    const provisioner = new VoiceProvisioner("data", {
      loadStt: async (model) => { loaded.push(model); },
      warmTts: async () => { ttsLoads += 1; },
      isSttCached: (model) => model === COHERE_NANO_MODEL,
      isTtsCached: () => true,
    });
    provisioner.start({ sttModel: COHERE_BIG_MODEL });
    assert.deepEqual(provisioner.statusForStt(COHERE_NANO_MODEL), { state: "ready", progress: 1, model: COHERE_NANO_MODEL });
    assert.deepEqual(provisioner.snapshot().tts, { state: "ready", progress: null, model: "phonon" });
    await tick();
    assert.deepEqual(loaded, [COHERE_BIG_MODEL], "only the uncached model loads");
    assert.equal(ttsLoads, 0);
    assert.deepEqual(provisioner.snapshot().stt, { state: "ready", progress: 1, model: COHERE_BIG_MODEL });
    const prepared = provisioner.prepare({ sttModel: COHERE_NANO_MODEL, tts: true });
    await tick();
    assert.equal(prepared.stt.state, "ready");
    assert.deepEqual(loaded, [COHERE_BIG_MODEL], "preparing an already-ready cached model does not load it");
    assert.equal(ttsLoads, 0);
  });

  it("never touches the network in tests without injected dependencies", async () => {
    const provisioner = new VoiceProvisioner("data");
    await provisioner.ensureStt(COHERE_BIG_MODEL);
    assert.equal(provisioner.snapshot().stt.state, "error");
    assert.match(provisioner.snapshot().stt.error ?? "", /disabled in tests/);
    await provisioner.ensureTts();
    assert.equal(provisioner.snapshot().tts.state, "error");
    assert.match(provisioner.snapshot().tts.error ?? "", /disabled in tests/);
  });
});
