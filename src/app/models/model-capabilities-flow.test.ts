// Model capabilities: catalog metadata is persisted per provider/model, unknown modalities are
// tried optimistically, provider answers confirm or reject them, and rejected media retries as a note.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { streamText, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { defaults } from "../../config/schema.js";
import { normalizeModelProfiles } from "../../llm/model-profiles.js";
import { withDb } from "../../storage/database.js";
import { withCatalog, withDir, until, withEnv } from "../../testing/toolkit.js";
import { createModelsSubsystem } from "./app-models.js";
import { loadContextWindows, loadModelCapabilities, saveModelCapabilities } from "./model-capabilities-store.js";
import { createHandleTurn } from "../turn/turn.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sse(text: string): Response {
  const line = JSON.stringify({
    id: "c1",
    created: 1,
    model: "m",
    choices: [{ delta: { content: text }, finish_reason: "stop" }],
  });
  return new Response(`data: ${line}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function stubFetch(handler: (url: string, body: string) => Response | Promise<Response>) {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; body: string }> = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, body });
    return handler(url, body);
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function configFor(dir: string, model: string) {
  return {
    ...defaults,
    dataDir: dir,
    modelProfiles: normalizeModelProfiles({
      default: { name: "Default", primary: { provider: "localprobe", model }, fallback: null },
    }),
  };
}

async function runModel(model: LanguageModel, messages: ModelMessage[]): Promise<{ text: string; error?: unknown }> {
  let error: unknown;
  const result = streamText({
    model,
    messages,
    maxRetries: 0,
    onError: ({ error: cause }) => { error = cause; },
  });
  let text = "";
  try {
    for await (const delta of result.textStream) text += delta;
  } catch (err) {
    error ??= err;
  }
  return { text, ...(error !== undefined ? { error } : {}) };
}

const imageMessage = (dir: string): ModelMessage[] => [{
  role: "user",
  content: [
    { type: "text", text: "look" },
    { type: "file", data: { type: "data", data: new Uint8Array(PNG) }, mediaType: "image/png", filename: join(dir, "pic.png") },
  ],
}];

describe("persisted model capabilities", () => {
  it("loads stored capabilities on boot, queries only unknown targets and keeps failures unknown", () =>
    withEnv({ PROVIDER: "localprobe", BASE_URL: "http://provider.test/v1", API_KEY: "test-key" }, () =>
      withDir("kou-capability-store-", async (dir) => {
        let mode: "ok" | "fail" = "ok";
        const stub = stubFetch((url) => {
          if (!url.endsWith("/models")) return new Response("not found", { status: 404 });
          if (mode === "fail") return new Response("down", { status: 503 });
          return new Response(JSON.stringify({
            data: [
              { id: "vision-a", architecture: { input_modalities: ["text", "image"] } },
              { id: "mystery" },
            ],
          }), { status: 200, headers: { "content-type": "application/json" } });
        });
        try {
          const config = configFor(dir, "vision-a");
          const first = createModelsSubsystem({ config, dataDir: dir });
          await first.initialize();
          await until(() => loadModelCapabilities(dir).get("localprobe/vision-a")?.vision === true);
          assert.deepEqual(first.resolveModel().capabilities, { vision: true, audio: false, video: false, documents: false });
          assert.equal(stub.calls.length, 1, "the first appearance queries the catalog once");

          const restarted = createModelsSubsystem({ config, dataDir: dir });
          await restarted.initialize();
          await new Promise((resolve) => setTimeout(resolve, 30));
          assert.equal(stub.calls.length, 1, "a boot with stored rows does not query the catalog");
          assert.deepEqual(restarted.resolveModel().capabilities, { vision: true, audio: false, video: false, documents: false });

          await restarted.replaceModelProfiles(normalizeModelProfiles({
            default: { name: "Default", primary: { provider: "localprobe", model: "mystery" }, fallback: null },
          }));
          assert.equal(stub.calls.length, 2, "a new model target asks the catalog once");
          assert.deepEqual(restarted.resolveModel().capabilities, {}, "listed without metadata stays unknown");
          assert.equal(loadModelCapabilities(dir).has("localprobe/mystery"), false, "unknown is not persisted as text-only");

          mode = "fail";
          await restarted.replaceModelProfiles(normalizeModelProfiles({
            default: { name: "Default", primary: { provider: "localprobe", model: "flaky" }, fallback: null },
          }));
          assert.equal(stub.calls.length, 5, "a failing catalog is retried a short number of times");
          assert.deepEqual(restarted.resolveModel().capabilities, {}, "a failed lookup stays unknown, not false");
          assert.equal(loadModelCapabilities(dir).has("localprobe/flaky"), false);
        } finally {
          stub.restore();
        }
      })));

  it("limits each model by its real context window, and an old saved value only fills in for an unknown one", () =>
    withEnv({ PROVIDER: undefined, BASE_URL: undefined, API_KEY: undefined }, () =>
      withCatalog({ probe: { baseURL: "http://provider.test/v1", api: "openai-completions", apiKeyEnv: "PROBE_KEY", contextWindow: 90_000 } }, () =>
        withDir("kou-context-window-", async (dir) => {
          const architecture = { input_modalities: ["text"] };
          let down = true;
          const stub = stubFetch(() => down ? new Response("down", { status: 503 }) : new Response(JSON.stringify({ data: [
            { id: "large", architecture, limit: { context: 1_000_000 } }, { id: "small", architecture, context_length: 32_000 }, { id: "silent", architecture },
          ] })));
          const target = (model: string, contextWindow: number | null = null) => ({ provider: "probe", model, contextWindow });
          const config = { ...defaults, dataDir: dir, modelProfiles: normalizeModelProfiles({
            default: { name: "Default", primary: target("large"), fallback: target("small") },
            own: { name: "Own", primary: target("large", 50_000), fallback: target("silent", 40_000) },
          }) };
          const windows = (models: ReturnType<typeof createModelsSubsystem>) => ["default", "own"].map((profile) => {
            const chosen = models.resolveModel({ profile });
            return [chosen.contextWindowOverride, chosen.fallbackContextWindowOverride];
          });
          for (const model of ["large", "small", "silent"]) saveModelCapabilities(dir, `probe/${model}`, { vision: false }, "catalog");
          try {
            const offline = createModelsSubsystem({ config, dataDir: dir });
            await offline.initialize();
            assert.deepEqual(windows(offline), [[90_000, 90_000], [50_000, 40_000]], "a boot does not wait for the catalog");
            await offline.refreshCapabilities();
            assert.equal(loadContextWindows(dir).size, 0, "an unreachable catalog is not an answer");
            down = false;
            const before = stub.calls.length;
            await createModelsSubsystem({ config, dataDir: dir }).refreshCapabilities();
            const asked = stub.calls.length;
            assert.ok(asked > before, "a row saved without a window asks for it");
            const restarted = createModelsSubsystem({ config, dataDir: dir });
            await restarted.initialize();
            assert.deepEqual(windows(restarted), [[1_000_000, 32_000], [1_000_000, 40_000]], "the published window replaces a saved one, which stays when the model publishes none");
            assert.equal(stub.calls.length, asked, "a restart already knows them");
            restarted.forgetProviderCapabilities("probe");
            assert.deepEqual([windows(restarted)[0], loadContextWindows(dir).size], [[90_000, 90_000], 0], "changing or removing the provider drops them");
          } finally {
            stub.restore();
          }
        }))));

  it("an explicit provider rejection is saved false and the turn retries with a note instead of the file", () =>
    withEnv({ PROVIDER: "localprobe", BASE_URL: "http://provider.test/v1", API_KEY: "test-key", KOU_MAX_CONTINUATIONS: "1" }, () =>
      withDir("kou-capability-turn-", async (dir) => {
        await writeFile(join(dir, "pic.png"), PNG);
        const bodies: string[] = [];
        let rejectFirst = true;
        const stub = stubFetch((url, body) => {
          if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
          bodies.push(body);
          if (rejectFirst) {
            rejectFirst = false;
            return new Response(JSON.stringify({
              error: { message: "This model does not support image input", type: "invalid_request_error" },
            }), { status: 400, headers: { "content-type": "application/json" } });
          }
          return sse("No puedo ver imágenes.");
        });
        try {
          const config = configFor(dir, "media-unknown");
          const models = createModelsSubsystem({ config, dataDir: dir });
          const handle = createHandleTurn({
            config,
            dataDir: dir,
            skillsDirs: [],
            memoryLimits: { user: 1375, memory: 2200 },
            systemChannel: "test",
            tools: {} as ToolSet,
            createProviderFor: models.createProviderFor,
            resolveModel: (ctx) => models.resolveModel(ctx),
          });
          const first = await handle("[file pic.png (image/png)] look", { user: "me", signal: new AbortController().signal });
          assert.equal(first.text, "No puedo ver imágenes.");
          assert.match(bodies[0] ?? "", /image_url|data:image\/png/, "unknown vision attaches the image optimistically");
          assert.doesNotMatch(bodies[1] ?? "", /image_url|data:image\/png/, "the retry does not send the image");
          assert.match(bodies[1] ?? "", /image input is not supported by the active model/);
          assert.deepEqual(loadModelCapabilities(dir).get("localprobe/media-unknown"), { vision: false });
          const saved = withDb(dir, (db) =>
            db.prepare("SELECT source FROM model_capabilities WHERE ref = ?").get("localprobe/media-unknown") as { source: string });
          assert.equal(saved.source, "learned");
          assert.equal(models.resolveModel().capabilities?.vision, false);

          bodies.length = 0;
          const second = await handle("[file pic.png (image/png)] look again", { user: "me", signal: new AbortController().signal });
          assert.equal(second.text, "No puedo ver imágenes.");
          assert.ok(bodies.length > 0);
          for (const body of bodies) {
            assert.doesNotMatch(body, /image_url|data:image\/png/, "a known unsupported modality is never sent");
            assert.match(body, /image input is not supported by the active model/);
          }
        } finally {
          stub.restore();
        }
      })));

  it("confirms accepted media, corrects a stored true when rejected, and ignores unrelated errors", () =>
    withEnv({ PROVIDER: "localprobe", BASE_URL: "http://provider.test/v1", API_KEY: "test-key" }, () =>
      withDir("kou-capability-learn-", async (dir) => {
        await writeFile(join(dir, "pic.png"), PNG);
        const stub = stubFetch((url, body) => {
          if (url.endsWith("/models")) return new Response("down", { status: 503 });
          const model = (JSON.parse(body) as { model?: string }).model ?? "";
          if (model === "see-model") return sse("saw it");
          if (model === "correct-model") {
            return new Response(JSON.stringify({ error: { message: "This model does not support image input" } }), {
              status: 400,
              headers: { "content-type": "application/json" },
            });
          }
          if (model === "invalid-model") {
            return new Response(JSON.stringify({
              error: { message: "Upstream request failed: [400101] The image or video data is invalid" },
            }), { status: 400, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({ error: { message: "Service overloaded" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        });
        try {
          const see = createModelsSubsystem({ config: configFor(dir, "see-model"), dataDir: dir });
          const accepted = await runModel(see.createProviderFor("localprobe/see-model").model, imageMessage(dir));
          assert.equal(accepted.text, "saw it");
          assert.deepEqual(loadModelCapabilities(dir).get("localprobe/see-model"), { vision: true });

          saveModelCapabilities(
            dir,
            "localprobe/correct-model",
            { vision: true, audio: false, video: false, documents: false },
            "catalog",
          );
          const correct = createModelsSubsystem({ config: configFor(dir, "correct-model"), dataDir: dir });
          await correct.initialize();
          assert.equal(correct.resolveModel().capabilities?.vision, true);
          const rejected = await runModel(correct.createProviderFor("localprobe/correct-model").model, imageMessage(dir));
          assert.ok(rejected.error !== undefined);
          assert.equal(correct.resolveModel().capabilities?.vision, false, "the stored true is corrected at once");
          assert.deepEqual(loadModelCapabilities(dir).get("localprobe/correct-model")?.vision, false);

          for (const model of ["invalid-model", "overloaded-model"]) {
            const unknown = createModelsSubsystem({ config: configFor(dir, model), dataDir: dir });
            const failed = await runModel(unknown.createProviderFor(`localprobe/${model}`).model, imageMessage(dir));
            assert.ok(failed.error !== undefined);
            assert.equal(loadModelCapabilities(dir).has(`localprobe/${model}`), false, "other errors do not mark the modality false");
            assert.deepEqual(unknown.resolveModel().capabilities, {});
          }
        } finally {
          stub.restore();
        }
      })));
});
