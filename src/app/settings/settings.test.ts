// What the app reads and changes on the server: voice, transcription, memory, compaction
// threshold and telemetry apply live; keys never travel. Model choices live in /model-profiles.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { until, withDir } from "../../testing/toolkit.js";
import type { McpManager } from "../../mcp/manager.js";
import { upsertMcpServer } from "../../mcp/manifest.js";
import { createMcpWiring } from "../app-mcp.js";
import {
  applySettings, readSettings,
  type MemoryEmbedderSnapshot, type MemoryRerankerSnapshot, type SettingsDeps, type SettingsSnapshot,
} from "./settings.js";
import type { VoiceSettings } from "../../voice/speak.js";
import type { VoiceModelsStatus } from "../../voice/provisioning.js";
import type { MemoryModelsStatus } from "../../memory/search/provisioning.js";
import { readVoiceChoice, writeVoiceChoice, type SearchChoice, type SttChoice, type VoiceChoice } from "./settings-store.js";

const MODELS: VoiceModelsStatus = {
  stt: { state: "ready", progress: 1, model: "cohere-transcribe-2.0-nano" },
  tts: { state: "downloading", progress: 0.42, model: "phonon" },
};

const MEMORY_MODELS: MemoryModelsStatus = {
  embedder: { state: "ready", progress: 1, model: "onnx-community/Qwen3-Embedding-0.6B-ONNX" },
  reranker: { state: "downloading", progress: 0.3, model: "onnx-community/Qwen3-Reranker-0.6B-ONNX" },
};

function rig(): { deps: SettingsDeps; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = { KOU_STT_PROVIDER: "openai", STT_LANGUAGE: "es" };
  let voice: VoiceSettings = {
    provider: "phonon", voice: "Noa", language: "es", speed: 1.0, providers: {},
    openai: { baseUrl: "https://tts.test/v1", apiKey: "sk-tts-secret", model: "tts-1", voice: "alloy", format: "mp3" },
  };
  let stt: SttChoice = { apiKey: "sk_secreto" };
  let memory: { embedder: MemoryEmbedderSnapshot; reranker: MemoryRerankerSnapshot } = {
    embedder: { provider: "local", baseUrl: "", model: "", hasKey: false },
    reranker: { provider: "http", baseUrl: "https://rerank.test/v1", model: "rerank-1", hasKey: true },
  };
  let threshold = 0.8;
  let telemetryEnabled = true;
  const memoryEntry = (entry: { provider?: string; baseUrl?: string; model?: string; apiKey?: string }, current: { provider: string; baseUrl: string; model: string; hasKey: boolean }) => ({
    provider: (entry.provider ?? current.provider) as "local" | "http",
    baseUrl: entry.baseUrl ?? current.baseUrl,
    model: entry.model ?? current.model,
    hasKey: entry.apiKey !== undefined ? entry.apiKey.trim() !== "" : current.hasKey,
  });
  return {
    env,
    deps: {
      voice: () => voice,
      stt: () => stt,
      memory: () => memory,
      voiceModels: () => MODELS,
      memoryModels: () => MEMORY_MODELS,
      compactionThreshold: () => threshold,
      env,
      setVoice: (patch: VoiceChoice) => {
        voice = {
          ...voice,
          ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
          ...(patch.voice !== undefined ? { voice: patch.voice } : {}),
          ...(patch.language !== undefined ? { language: patch.language } : {}),
          ...(patch.speed !== undefined ? { speed: patch.speed } : {}),
          providers: { ...voice.providers, ...(patch.providers ?? {}) },
          ...(patch.openai !== undefined
            ? { openai: { ...(voice.openai ?? { baseUrl: "", apiKey: "", model: "", voice: "alloy", format: "mp3" }), ...patch.openai } }
            : {}),
        };
      },
      setStt: (patch: SttChoice) => { stt = { ...stt, ...patch }; },
      setMemory: (patch: SearchChoice) => {
        if (patch.embedder !== undefined) memory = { ...memory, embedder: memoryEntry(patch.embedder, memory.embedder) };
        if (patch.reranker !== undefined) memory = { ...memory, reranker: memoryEntry(patch.reranker, memory.reranker) };
      },
      setCompactionThreshold: (value: number) => { threshold = value; },
      telemetry: () => ({ enabled: telemetryEnabled }),
      setTelemetry: (enabled: boolean) => {
        telemetryEnabled = enabled;
      },
    },
  };
}

describe("what the app reads from the server", () => {
  it("reads voice, transcription, memory, compaction and telemetry — never the keys", () => {
    const { deps } = rig();
    const snapshot = readSettings(deps);
    assert.equal(snapshot.telemetry.enabled, true, "anonymous telemetry defaults to enabled");
    const telemetryOff = applySettings({ telemetry: { enabled: false } }, deps);
    assert.equal(telemetryOff.telemetry.enabled, false);
    const telemetryOn = applySettings({ telemetry: { enabled: true } }, deps);
    assert.equal(telemetryOn.telemetry.enabled, true);
    for (const [patch, error] of [
      [{ telemetry: "off" }, /telemetry has to be an object/],
      [{ telemetry: { enabled: "no" } }, /telemetry\.enabled has to be a boolean/],
      [{ telemetry: { enabled: true, extra: 1 } }, /telemetry: unknown field extra/],
    ] as Array<[unknown, RegExp]>) {
      assert.throws(() => applySettings(patch, deps), error);
    }
    assert.deepEqual(snapshot.voice, {
      provider: "phonon", voice: "Noa", language: "es", speed: 1.0,
      engines: ["phonon", "openai"],
      openai: { baseUrl: "https://tts.test/v1", model: "tts-1", voice: "alloy", format: "mp3", hasKey: true },
      models: MODELS,
    });
    assert.equal(snapshot.stt.provider, "openai");
    assert.equal(snapshot.stt.baseUrl, "");
    assert.equal(snapshot.stt.hasKey, true, "the app reports whether a credential exists");
    assert.equal(snapshot.compactionThreshold, 0.8);
    const serialized = JSON.stringify(snapshot);
    assert.equal(serialized.includes("sk_secreto"), false, "the transcription key never leaves the server");
    assert.equal(serialized.includes("sk-tts-secret"), false, "the TTS key never leaves the server");
  });

  it("defaults transcription to local Cohere and reports idle local models when nothing is saved", () => {
    const { deps } = rig();
    deps.env = {};
    const snapshot = readSettings(deps);
    assert.equal(snapshot.stt.provider, "local");
    assert.equal(snapshot.stt.model, "");
    const legacy = rig();
    legacy.deps.env = {};
    legacy.deps.stt = () => ({ provider: "groq" });
    assert.equal(readSettings(legacy.deps).stt.provider, "local");

    const bare = rig();
    delete bare.deps.voiceModels;
    assert.deepEqual(readSettings(bare.deps).voice.models, {
      stt: { state: "idle", progress: null, model: "cohere-transcribe-2.0-nano" },
      tts: { state: "idle", progress: null, model: "phonon" },
    });
  });

  it("reads semantic search settings and provisioning status without exposing keys", () => {
    const { deps } = rig();
    assert.deepEqual(readSettings(deps).memory, {
      embedder: { provider: "local", baseUrl: "", model: "", hasKey: false },
      reranker: { provider: "http", baseUrl: "https://rerank.test/v1", model: "rerank-1", hasKey: true },
      models: MEMORY_MODELS,
    });
    const bare = rig();
    delete bare.deps.memory;
    delete bare.deps.memoryModels;
    assert.deepEqual(readSettings(bare.deps).memory, {
      embedder: { provider: "local", baseUrl: "", model: "", hasKey: false },
      reranker: { provider: "local", baseUrl: "", model: "", hasKey: false },
      models: {
        embedder: { state: "idle", progress: null, model: "onnx-community/Qwen3-Embedding-0.6B-ONNX" },
        reranker: { state: "idle", progress: null, model: "onnx-community/Qwen3-Reranker-0.6B-ONNX" },
      },
    });
  });
});

describe("what the app changes on the server", () => {
  it("rejects old global model, provider, reasoning or window fields and applies nothing", () => {
    const { deps } = rig();
    for (const patch of [
      { apiKey: "x" },
      { model: "otro/modelo" },
      { provider: { name: "x" } },
      { reasoning: "high" },
      { fallback: "backup/old" },
      { contextWindow: 128_000 },
    ]) {
      assert.throws(() => applySettings(patch, deps), /is not available/);
    }
    assert.throws(() => applySettings("no es un objeto", deps), /JSON object/);
    const snapshot: SettingsSnapshot = readSettings(deps);
    assert.equal(snapshot.compactionThreshold, 0.8);
  });

  it("changes voice, remote voice, transcription and compaction live and validates them", () => {
    const { deps } = rig();
    const voice = applySettings({ voice: {
      provider: "piper", voice: "es_ES", language: "es", speed: 1.1,
      engine: { name: "piper", command: "piper", args: ["--model", "es.onnx", "--output_file", "{output}"], format: "wav" },
    } }, deps);
    assert.equal(voice.voice.provider, "piper");
    assert.deepEqual(voice.voice.engines, ["phonon", "openai", "piper"]);
    assert.equal(JSON.stringify(voice).includes("es.onnx"), false, "engine args are not exposed");

    const remote = applySettings({ voice: {
      provider: "openai",
      openai: { baseUrl: "https://api.example.test", apiKey: "sk-nueva", model: "gpt-4o-mini-tts", voice: "nova", format: "wav" },
    } }, deps);
    assert.equal(remote.voice.provider, "openai");
    assert.deepEqual(remote.voice.openai, {
      baseUrl: "https://api.example.test", model: "gpt-4o-mini-tts", voice: "nova", format: "wav", hasKey: true,
    });
    assert.equal(JSON.stringify(remote).includes("sk-nueva"), false);

    const stt = applySettings({ stt: {
      provider: "openai", language: "en", model: "whisper-1", baseUrl: "https://api.example.test/v1", apiKey: "sk-stt",
    } }, deps);
    assert.equal(stt.stt.provider, "openai");
    assert.equal(stt.stt.language, "en");
    assert.equal(stt.stt.model, "whisper-1");
    assert.equal(stt.stt.baseUrl, "https://api.example.test/v1");
    assert.equal(stt.stt.hasKey, true);
    const local = applySettings({ stt: { provider: "local", model: "cohere-transcribe-2.0", apiKey: "" } }, deps);
    assert.equal(local.stt.provider, "local");
    assert.equal(local.stt.model, "cohere-transcribe-2.0");
    assert.equal(local.stt.hasKey, false, "an empty key removes the credential");

    const tuning = applySettings({ compactionThreshold: 0.65 }, deps);
    assert.equal(tuning.compactionThreshold, 0.65);

    const invalid: Array<[unknown, RegExp]> = [
      [{ voice: { provider: "nope" } }, /unknown voice engine/],
      [{ voice: { speed: 9 } }, /between 0.5 and 3/],
      [{ voice: { openai: { format: "ogg" } } }, /mp3.*wav/],
      [{ voice: { openai: { extra: true } } }, /voice\.openai: unknown field extra/],
      [{ voice: { engine: { name: "bad", command: "x", args: ["-o"], format: "wav" } } }, /include \{output\}/],
      [{ voice: { engine: { name: "openai", command: "x", args: ["{output}"], format: "wav" } } }, /other than "phonon" or "openai"/],
      [{ stt: { provider: "other" } }, /unknown transcription provider/],
      [{ stt: { baseUrl: 5 } }, /stt\.baseUrl has to be text/],
      [{ compactionThreshold: 2 }, /between 0.1 and 0.95/],
    ];
    for (const [patch, error] of invalid) assert.throws(() => applySettings(patch, deps), error);
    assert.equal(readSettings(deps).compactionThreshold, 0.65, "failed patches apply nothing");

    assert.throws(() => applySettings({ voice: { provider: "supertonic" } }, deps), /unknown voice engine/);
  });

  it("keeps a copy of an invalid settings file before saving over it", () =>
    withDir("kou-settings-invalid-", async (dir) => {
      const path = join(dir, "voice.json");
      writeFileSync(path, '{ "voice": "Noa", }');
      writeVoiceChoice(dir, { language: "en" });
      assert.equal(readVoiceChoice(dir).language, "en");
      assert.equal(readFileSync(`${path}.invalid.bak`, "utf-8"), '{ "voice": "Noa", }');
    }));

  it("applies an MCP change made while the servers are still loading", () =>
    withDir("kou-settings-mcp-", async (dir) => {
      const save = (name: string) => upsertMcpServer(dir, { name, command: "node", args: [] });
      save("first");
      let release!: () => void;
      const slow = new Promise<void>((resolve) => { release = resolve; });
      const connected: string[][] = [];
      const wiring = createMcpWiring({
        dataDir: dir, rawConfig: {}, mcpCatalog: () => [],
        mcp: {
          close: async () => undefined,
          connect: async (configs: Array<{ name: string }>) => { connected.push(configs.map((c) => c.name)); await slow; },
        } as unknown as McpManager,
      });
      try {
        await until(() => connected.length === 1);
        save("second");
        const reload = wiring.loadMcp();
        release();
        await reload;
        assert.deepEqual(connected, [["first"], ["first", "second"]]);
      } finally {
        wiring.stop();
      }
    }));

  it("migrates a saved Supertonic voice choice to Phonon once and keeps a backup", async () => {
    await withDir("kou-voice-migrate-", async (dir) => {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "voice.json");
      writeFileSync(file, JSON.stringify({
        provider: "supertonic", voice: "F1", language: "es", speed: 1.3,
        openai: { baseUrl: "https://tts.test/v1", apiKey: "sk-old", model: "tts-1", voice: "alloy", format: "mp3" },
      }));
      const migrated = readVoiceChoice(dir);
      assert.deepEqual([migrated.provider, migrated.voice, migrated.speed, migrated.language], ["phonon", "", 1, "es"]);
      assert.equal(migrated.openai?.apiKey, "sk-old");
      const backup = JSON.parse(readFileSync(`${file}.bak`, "utf8")) as Record<string, unknown>;
      assert.equal(backup["provider"], "supertonic");
      assert.ok(existsSync(`${file}.bak`));
      const again = readVoiceChoice(dir);
      assert.deepEqual([again.provider, again.voice, again.speed], ["phonon", "", 1]);
    });
  });

  it("changes semantic search live: embeddings stay on, the reranker can be disabled and keys stay hidden", () => {
    const { deps } = rig();
    const http = applySettings({ memory: {
      embedder: { provider: "http", baseUrl: "https://embed.test/v1", model: "embed-1", apiKey: "sk-embed" },
      reranker: { provider: "off" },
    } }, deps);
    assert.deepEqual(http.memory.embedder, { provider: "http", baseUrl: "https://embed.test/v1", model: "embed-1", hasKey: true });
    assert.equal(http.memory.reranker.provider, "off");
    assert.equal(JSON.stringify(http).includes("sk-embed"), false, "the embedding key never leaves the server");
    const cleared = applySettings({ memory: { embedder: { provider: "local", baseUrl: "", model: "", apiKey: "" } } }, deps);
    assert.equal(cleared.memory.embedder.provider, "local");
    assert.equal(cleared.memory.embedder.hasKey, false, "an empty key removes the credential");

    const invalid: Array<[unknown, RegExp]> = [
      [{ memory: { embedder: { provider: "off" } } }, /embeddings stay on/],
      [{ memory: { reranker: { provider: "nope" } } }, /unknown reranker provider/],
      [{ memory: { embedder: { provider: "http", baseUrl: "", model: "" } } }, /memory\.embedder\.baseUrl is required/],
      [{ memory: { reranker: { provider: "http", baseUrl: "https://x.test", model: "" } } }, /memory\.reranker\.model is required/],
      [{ memory: { embedder: { extra: true } } }, /memory\.embedder: unknown field extra/],
      [{ memory: { embedder: { model: 5 } } }, /memory\.embedder\.model has to be text/],
    ];
    for (const [patch, error] of invalid) assert.throws(() => applySettings(patch, deps), error);
    assert.equal(readSettings(deps).memory.embedder.provider, "local", "failed patches apply nothing");
  });
});
