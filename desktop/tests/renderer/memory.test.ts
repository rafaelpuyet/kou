import { afterEach, describe, expect, it, vi } from "vitest";
import { KouApi } from "../../src/renderer/src/api/client";
import type { ServerSettings } from "../../src/renderer/src/api/models";
import {
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_RERANKER_MODEL,
  parseServerSettings,
} from "../../src/renderer/src/api/models";
import {
  DEFAULT_MEMORY_DRAFT,
  draftFromMemorySettings,
  memoryDirty,
  memoryNeedsLocal,
  memoryPatchFromDraft,
  prepareOptionsForMemoryDraft,
  validateMemoryDraft,
} from "../../src/renderer/src/components/screens/memory";

afterEach(() => {
  vi.unstubAllGlobals();
});

function settings(partial: Partial<ServerSettings> = {}): ServerSettings {
  return {
    voice: {
      provider: "phonon",
      voice: "F1",
      language: "en",
      speed: 1.3,
      engines: ["phonon"],
      openai: { baseUrl: "", model: "", voice: "alloy", format: "mp3", hasKey: false },
      models: {
        stt: { state: "idle", progress: null, model: "", error: "" },
        tts: { state: "idle", progress: null, model: "", error: "" },
      },
    },
    stt: { provider: "local", language: "", model: "", baseUrl: "", hasKey: false },
    memory: {
      embedder: { provider: "local", baseUrl: "", model: "", hasKey: false },
      reranker: { provider: "local", baseUrl: "", model: "", hasKey: false },
      models: {
        embedder: { state: "ready", progress: 1, model: DEFAULT_EMBEDDING_MODEL, error: "" },
        reranker: { state: "downloading", progress: 0.25, model: DEFAULT_RERANKER_MODEL, error: "" },
      },
    },
    compactionThreshold: 0.8,
    telemetry: { enabled: true },
    ...partial,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("memory settings", () => {
  it("builds a draft from local defaults and maps external providers", () => {
    const local = draftFromMemorySettings(settings());
    expect(local).toEqual(DEFAULT_MEMORY_DRAFT);
    expect(memoryDirty(local, settings())).toBe(false);

    const snapshot = settings({
      memory: {
        embedder: {
          provider: "http",
          baseUrl: "https://embed.example.test/v1",
          model: "embed-1",
          hasKey: true,
        },
        reranker: {
          provider: "off",
          baseUrl: "https://rerank.example.test/v1",
          model: "rerank-1",
          hasKey: true,
        },
        models: {
          embedder: { state: "idle", progress: null, model: DEFAULT_EMBEDDING_MODEL, error: "" },
          reranker: { state: "idle", progress: null, model: DEFAULT_RERANKER_MODEL, error: "" },
        },
      },
    });
    const draft = draftFromMemorySettings(snapshot);
    expect(draft).toMatchObject({
      embedderProvider: "http",
      embedderBaseUrl: "https://embed.example.test/v1",
      embedderModel: "embed-1",
      embedderHasKey: true,
      rerankerEnabled: false,
    });
    expect(memoryDirty({ ...draft, embedderApiKey: "sk-new" }, snapshot)).toBe(true);
  });

  it("validates endpoint and model only for enabled external providers", () => {
    expect(validateMemoryDraft(DEFAULT_MEMORY_DRAFT)).toBeNull();
    expect(validateMemoryDraft({ ...DEFAULT_MEMORY_DRAFT, rerankerEnabled: false })).toBeNull();
    expect(
      validateMemoryDraft({
        ...DEFAULT_MEMORY_DRAFT,
        embedderProvider: "http",
        embedderBaseUrl: " ",
        embedderModel: "embed-1",
      }),
    ).toBe("settings.memoryEmbedderUrlRequired");
    expect(
      validateMemoryDraft({
        ...DEFAULT_MEMORY_DRAFT,
        embedderProvider: "http",
        embedderBaseUrl: "https://embed.test/v1",
        embedderModel: "",
      }),
    ).toBe("settings.memoryEmbedderModelRequired");
    expect(
      validateMemoryDraft({
        ...DEFAULT_MEMORY_DRAFT,
        rerankerProvider: "http",
        rerankerBaseUrl: "",
        rerankerModel: "rerank-1",
      }),
    ).toBe("settings.memoryRerankerUrlRequired");
    expect(
      validateMemoryDraft({
        ...DEFAULT_MEMORY_DRAFT,
        rerankerEnabled: false,
        rerankerProvider: "http",
        rerankerBaseUrl: "",
        rerankerModel: "",
      }),
    ).toBeNull();
  });

  it("builds patches and omits untouched keys while sending cleared ones", () => {
    const base = draftFromMemorySettings(settings());
    expect(memoryPatchFromDraft(base)).toEqual({
      memory: {
        embedder: { provider: "local", baseUrl: "", model: "" },
        reranker: { provider: "local", baseUrl: "", model: "" },
      },
    });
    expect(memoryPatchFromDraft({ ...base, rerankerEnabled: false }).memory?.reranker?.provider).toBe("off");
    const external = memoryPatchFromDraft({
      ...base,
      embedderProvider: "http",
      embedderBaseUrl: " https://embed.test/v1 ",
      embedderModel: " embed-1 ",
      embedderApiKey: " sk-embed ",
      rerankerProvider: "http",
      rerankerBaseUrl: " https://rerank.test/v1 ",
      rerankerModel: " rerank-1 ",
      rerankerApiKey: " sk-rerank ",
    });
    expect(external.memory?.embedder).toEqual({
      provider: "http",
      baseUrl: "https://embed.test/v1",
      model: "embed-1",
      apiKey: "sk-embed",
    });

    const saved = settings({
      memory: {
        embedder: { provider: "http", baseUrl: "https://embed.test/v1", model: "embed-1", hasKey: true },
        reranker: { provider: "http", baseUrl: "https://rerank.test/v1", model: "rerank-1", hasKey: true },
        models: {
          embedder: { state: "idle", progress: null, model: "", error: "" },
          reranker: { state: "idle", progress: null, model: "", error: "" },
        },
      },
    });
    const draft = draftFromMemorySettings(saved);
    expect(memoryPatchFromDraft(draft).memory?.embedder).not.toHaveProperty("apiKey");
    const cleared = memoryPatchFromDraft({ ...draft, embedderClearKey: true, rerankerClearKey: true });
    expect(cleared.memory?.embedder?.apiKey).toBe("");
    expect(cleared.memory?.reranker?.apiKey).toBe("");
  });

  it("prepares only the local models in use and parses older server defaults", () => {
    expect(memoryNeedsLocal(DEFAULT_MEMORY_DRAFT)).toEqual({ embedder: true, reranker: true });
    expect(prepareOptionsForMemoryDraft(DEFAULT_MEMORY_DRAFT)).toEqual({
      embedderModel: DEFAULT_EMBEDDING_MODEL,
      rerankerModel: DEFAULT_RERANKER_MODEL,
    });
    expect(
      prepareOptionsForMemoryDraft({
        ...DEFAULT_MEMORY_DRAFT,
        embedderProvider: "http",
        rerankerEnabled: false,
      }),
    ).toEqual({});

    expect(parseServerSettings({ provider: { name: "oc-go" }, model: "m" })).toBeNull();
    const legacy = parseServerSettings({
      voice: { provider: "phonon", voice: "", language: "en", speed: 1.0, engines: [] },
    });
    expect(legacy?.memory.embedder.provider).toBe("local");
    expect(legacy?.memory.models.embedder).toEqual({
      state: "idle",
      progress: null,
      model: DEFAULT_EMBEDDING_MODEL,
      error: "",
    });
    const parsed = parseServerSettings({
      memory: {
        embedder: { provider: "off", baseUrl: "", model: "", hasKey: false },
        reranker: {
          provider: "http",
          baseUrl: "https://rerank.test/v1",
          model: "rerank-1",
          hasKey: true,
        },
        models: {
          embedder: { state: "downloading", progress: 0.5 },
          reranker: { state: "ready", progress: 1, model: DEFAULT_RERANKER_MODEL },
        },
      },
    });
    expect(parsed?.memory.embedder.provider).toBe("local");
    expect(parsed?.memory.reranker.provider).toBe("http");
    expect(parsed?.memory.models.embedder.model).toBe(DEFAULT_EMBEDDING_MODEL);
  });
});

describe("memory API client", () => {
  it("requests local model preparation and surfaces server errors", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          models: {
            embedder: { state: "downloading", progress: 0.3, model: DEFAULT_EMBEDDING_MODEL },
            reranker: { state: "ready", progress: 1, model: DEFAULT_RERANKER_MODEL },
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true, models: {} }))
      .mockResolvedValueOnce(jsonResponse({ error: "memory preparation is not available" }, 404));
    vi.stubGlobal("fetch", fetchMock);
    const api = new KouApi({ baseUrl: "http://127.0.0.1:8788", token: "device-token" });

    const models = await api.memoryPrepare({
      embedderModel: DEFAULT_EMBEDDING_MODEL,
      rerankerModel: DEFAULT_RERANKER_MODEL,
    });
    expect(models.embedder.state).toBe("downloading");
    expect(models.reranker.state).toBe("ready");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8788/memory/prepare");
    expect(init.method).toBe("POST");

    const partial = await api.memoryPrepare({ reranker: true });
    expect(partial.embedder.model).toBe(DEFAULT_EMBEDDING_MODEL);
    await expect(api.memoryPrepare({ reranker: true })).rejects.toThrow(
      "memory preparation is not available",
    );
  });
});
