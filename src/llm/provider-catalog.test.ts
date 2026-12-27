// The provider's model list: what it publishes, what is kept and what a turn sends back.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { streamText } from "ai";
import { normalizeReasoning } from "./model-profiles.js";
import { createProvider, fetchCatalog, fetchCatalogModels, modelCapabilities, resolveModelMetadata } from "./provider.js";

interface Captured { headers: Record<string, string>; body: string; }

function capture(reply: Response | ((body: string) => Response)): { seen: Captured[]; restore: () => void } {
  const seen: Captured[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: { headers?: unknown; body?: unknown }) => {
    const headers: Record<string, string> = {};
    new Headers((init?.headers ?? {}) as HeadersInit).forEach((value, name) => { headers[name] = value; });
    const value = init?.body;
    const body = typeof value === "string" ? value
      : value instanceof Uint8Array ? Buffer.from(value).toString("binary") : "";
    seen.push({ headers, body });
    return typeof reply === "function" ? reply(body) : reply.clone();
  }) as typeof fetch;
  return { seen, restore: () => (globalThis.fetch = original) };
}

describe("the model list and capabilities a provider publishes", () => {
  const catalog = {
    local: { api: "openai-completions", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "API_KEY" },
    listed: { api: "openai-completions", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "API_KEY", models: ["fixed-a", "fixed-b"] },
  } as const;
  const ctx = { catalog: catalog as never, env: { API_KEY: "k" } as NodeJS.ProcessEnv };

  it("asks the endpoint, lets a catalog list win, maps modalities and falls back on failure", async () => {
    const cap = capture(new Response(JSON.stringify({ data: [{ id: "m-one" }, { id: "m-two" }, { object: "model" }] }), { status: 200 }));
    try {
      assert.deepEqual(await fetchCatalogModels("local", ctx), ["m-one", "m-two"]);
      assert.equal(cap.seen.length, 1, "one request for the list");
      assert.deepEqual(await fetchCatalogModels("listed", ctx), ["fixed-a", "fixed-b"]);
      assert.equal(cap.seen.length, 1, "no request when the catalog already names them");
    } finally {
      cap.restore();
    }
    const down = capture(new Response("nope", { status: 500 }));
    try {
      assert.deepEqual(await fetchCatalogModels("local", ctx), []);
      assert.deepEqual(await fetchCatalogModels("absent", ctx), []);
    } finally {
      down.restore();
    }
    const cost = (input: number, output: number) => ({ text: { input: { price: input }, output: { price: output } } });
    const rows = [
      { id: "chat-paid", type: "chat", cost: cost(1, 2), limit: { context: 200_000 } },
      { id: "chat-gratis", type: "chat", cost: cost(0, 0) },
      { id: "picture", type: "image", cost: cost(1, 2) },
      { id: "vectors", type: "embedding", cost: cost(1, 0) },
    ];
    const zen = capture(new Response(JSON.stringify({ data: rows }), { status: 200 }));
    try {
      const at = (baseURL: string) => ({ ...ctx, catalog: { oc: { api: "openai-completions", baseURL, apiKeyEnv: "API_KEY" } } as never });
      const zenCtx = at("https://opencode.ai/inference/openai/v1");
      assert.deepEqual(await fetchCatalog("oc", zenCtx), [{ id: "chat-paid", context: 200_000 }, { id: "chat-gratis", free: true }]);
      assert.deepEqual(await fetchCatalogModels("oc", zenCtx), ["chat-paid", "chat-gratis"]);
      assert.match(zen.seen[0]!.headers["user-agent"] ?? "", /^kou\//);
      assert.equal((await fetchCatalogModels("oc", at("https://opencode.ai/zen/go/v1"))).length, rows.length, "the Go list is not filtered");
    } finally {
      zen.restore();
    }
    const modalities = capture(new Response(JSON.stringify({ data: [
      { id: "vision-a", architecture: { input_modalities: ["text", "image", "audio"] } },
      { id: "text-b" },
      { id: "video-c", architecture: { input_modalities: ["text", "video"] } },
      { id: "zen-image", modalities: { input: ["text", "image/jpeg"] } },
      { id: "legacy-and-modern", architecture: { input_modalities: ["text", "image"] }, modalities: { input: ["video/mp4"] } },
    ] }), { status: 200 }));
    try {
      const listed = await fetchCatalog("local", ctx);
      assert.deepEqual(listed, [
        { id: "vision-a", images: true, audio: true, video: false, documents: false },
        { id: "text-b" },
        { id: "video-c", images: false, audio: false, video: true, documents: false },
        { id: "zen-image", images: true, audio: false, video: false, documents: false },
        { id: "legacy-and-modern", images: true, audio: false, video: true, documents: false },
      ]);
      assert.deepEqual(modelCapabilities(listed[0]), { vision: true, audio: true, video: false, documents: false });
      assert.equal(modelCapabilities(listed[1]), undefined, "a listed model without modality metadata stays unknown");
      assert.deepEqual(
        modelCapabilities(await resolveModelMetadata({ model: "local/vision-a" }, ctx)),
        { vision: true, audio: true, video: false, documents: false },
      );
      assert.equal(
        modelCapabilities(await resolveModelMetadata({ model: "local/text-b" }, ctx)),
        undefined,
        "listed without metadata is unknown, not text-only",
      );
    } finally {
      modalities.restore();
    }
    const failed = capture(new Response("nope", { status: 500 }));
    try {
      assert.equal(modelCapabilities(await resolveModelMetadata({ model: "local/vision-a" }, ctx)), undefined);
      assert.equal(failed.seen.length, 3, "the catalog lookup retries a failing endpoint a short number of times");
    } finally {
      failed.restore();
    }
  });

  it("lists each model with the reasoning levels its provider publishes, and sends the chosen one", async () => {
    const published = capture(new Response(JSON.stringify({ data: [
      { id: "router", supported_parameters: ["reasoning"], reasoning: { supported_efforts: ["max", "high", "low"] } },
      { id: "relay", capabilities: { reasoning: { supported: true, effort: ["none", "high"] } } },
      { id: "silent", supported_parameters: ["reasoning"] },
      { id: "plain" },
    ] }), { status: 200 }));
    try {
      assert.deepEqual(await fetchCatalog("local", ctx), [
        { id: "router", reasoning: true, reasoningLevels: ["low", "high", "max"] },
        { id: "relay", reasoning: true, reasoningLevels: ["none", "high"] },
        { id: "silent", reasoning: true },
        { id: "plain" },
      ]);
    } finally {
      published.restore();
    }
    const account = capture(new Response(JSON.stringify({ models: [
      { slug: "gpt-shown", visibility: "list", context_window: 272_000, supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }, { effort: "ultra" }] },
      { slug: "gpt-internal", visibility: "hide" },
    ] }), { status: 200 }));
    try {
      assert.deepEqual(await fetchCatalog("local", ctx), [
        { id: "gpt-shown", context: 272_000, reasoning: true, reasoningLevels: ["low", "max"] },
      ]);
    } finally {
      account.restore();
    }
    const turn = capture(new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }));
    try {
      const reasoning = normalizeReasoning("max") as "xhigh";
      await streamText({ model: createProvider({ model: "local/router" }, ctx).model, prompt: "hi", reasoning, maxRetries: 0, onError: () => {} }).consumeStream();
      assert.equal((JSON.parse(turn.seen[0]!.body) as Record<string, unknown>)["reasoning_effort"], "max");
    } finally {
      turn.restore();
    }
  });
});
