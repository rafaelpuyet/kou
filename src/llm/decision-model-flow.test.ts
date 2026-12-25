import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decisionEndpointFor, requestDecision } from "./decision-model.js";
import { fetchCatalogModels, fetchDecisionModels } from "./provider-catalog.js";
import { createClassifyTool } from "../tools/classify.js";
import { createCodemodeTool } from "../tools/codemode/index.js";
import { Policy } from "../tools/policy.js";
import { runExecute, untrustedPayload, withDir } from "../testing/toolkit.js";

describe("the decision model", () => {
  const catalog = {
    zen: { api: "openai-completions", baseURL: "https://opencode.ai/inference/openai/v1", apiKeyEnv: "ZEN_KEY" },
    local: { api: "openai-completions", baseURL: "http://127.0.0.1:8100/v1", apiKeyEnv: "LOCAL_KEY" },
  } as const;

  it("derives the systemone endpoint and posts the request with a bearer only when there is a key", async () => {
    assert.equal(
      decisionEndpointFor("https://opencode.ai/inference/openai/v1"),
      "https://opencode.ai/inference/systemone/v1/systemone",
    );
    assert.equal(decisionEndpointFor("https://opencode.ai/zen/go/v1"), "https://opencode.ai/zen/go/v1/systemone");
    assert.equal(decisionEndpointFor("https://opencode.ai/zen/v1"), "https://opencode.ai/zen/v1/systemone");
    assert.equal(decisionEndpointFor("http://127.0.0.1:8100/v1"), "http://127.0.0.1:8100/v1/systemone");

    const seen: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({ model: "jev-1.13-free", answers: { mood: { type: "noul", noul: 0.9 } }, usage: {} }),
        { status: 200 },
      );
    }) as typeof fetch;
    const request = { state: "I am happy", questions: { mood: { type: "noul", noul: 0.9 } } };
    assert.deepEqual(
      await requestDecision({ provider: "zen", model: "jev-1.13-free" }, request, {
        catalog: catalog as never,
        env: {},
        fetchFn,
      }),
      { model: "jev-1.13-free", answers: { mood: { type: "noul", noul: 0.9 } } },
    );
    assert.equal(seen[0]!.url, "https://opencode.ai/inference/systemone/v1/systemone");
    assert.equal(seen[0]!.headers.get("authorization"), null, "no bearer when the provider has no key");
    assert.deepEqual(seen[0]!.body, { model: "jev-1.13-free", ...request });

    await requestDecision({ provider: "local", model: "jevk5-4b" }, request, {
      catalog: catalog as never,
      env: { LOCAL_KEY: "synthetic-key" },
      fetchFn,
    });
    assert.equal(seen[1]!.url, "http://127.0.0.1:8100/v1/systemone");
    assert.equal(seen[1]!.headers.get("authorization"), "Bearer synthetic-key");
  });

  it("reports provider errors briefly and rejects malformed answers or an unconfigured model", async () => {
    const ctx = { catalog: catalog as never, env: {} };
    const reply = (status: number, body: string) => (async () => new Response(body, { status })) as typeof fetch;
    await assert.rejects(
      requestDecision({ provider: "zen", model: "jev-1.13-free" }, { state: "s", questions: {} }, {
        ...ctx,
        fetchFn: reply(400, JSON.stringify({ error: { type: "invalid_request", message: "questions must be an object" } })),
      }),
      /questions must be an object/,
    );
    await assert.rejects(
      requestDecision({ provider: "zen", model: "jev-1.13-free" }, { state: "s", questions: {} }, {
        ...ctx,
        fetchFn: reply(502, JSON.stringify({ error: "upstream unavailable" })),
      }),
      /upstream unavailable/,
    );
    await assert.rejects(
      requestDecision({ provider: "zen", model: "jev-1.13-free" }, { state: "s", questions: {} }, {
        ...ctx,
        fetchFn: reply(200, JSON.stringify({ model: "jev-1.13-free" })),
      }),
      /invalid response/,
    );
    await assert.rejects(
      requestDecision({ provider: "", model: "" }, { state: "s", questions: {} }, ctx),
      /No decision model is configured/,
    );
  });

  it("separates published decision models from chat models and honors a declared list", async () => {
    const calls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({
          data: [
            { id: "chat-1", type: "chat" },
            { id: "dec-1", type: "decision" },
            { id: "picture", type: "image" },
            { id: "dec-2", type: "decision" },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    try {
      const ctx = { catalog: catalog as never, env: {} };
      assert.deepEqual(await fetchCatalogModels("zen", ctx), ["chat-1"]);
      assert.deepEqual(await fetchDecisionModels("zen", ctx), ["dec-1", "dec-2"]);
      assert.equal(calls.length, 2);
      const declared = {
        local: { ...catalog.local, decisionModels: ["jevk5-4b"] },
      } as const;
      assert.deepEqual(await fetchDecisionModels("local", { catalog: declared as never, env: {} }), ["jevk5-4b"]);
      assert.equal(calls.length, 2, "a declared list makes no request");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("exposes classify inside codemode only, with policy gating", () =>
    withDir("kou-decision-classify-", async (dir) => {
      const requests: Array<{ state: string; questions: Record<string, unknown> }> = [];
      const policy = new Policy({ dataDir: dir });
      const classify = createClassifyTool({ dataDir: dir, policy }, async (request) => {
        requests.push(request);
        return { model: "jev-1.13-free", answers: { mood: "positive" } };
      });
      const codemode = createCodemodeTool(
        { dataDir: dir, policy },
        { catalog: () => [], coreTools: () => ({ classify }) },
      );
      const result = (await runExecute(codemode, {
        action: "run",
        code: `return await tools.classify({ state: "I love it", questions: { mood: { type: "noul", noul: 0.9 } } });`,
      })) as { ok: boolean; output: string };
      assert.equal(result.ok, true);
      assert.deepEqual(requests, [{ state: "I love it", questions: { mood: { type: "noul", noul: 0.9 } } }]);
      assert.deepEqual(untrustedPayload(result), {
        ok: true,
        output: { model: "jev-1.13-free", answers: { mood: "positive" } },
      });

      policy.updateRules({ toolRules: { classify: "deny" } });
      const refused = (await runExecute(codemode, {
        action: "run",
        code: `return await tools.classify({ state: "x", questions: {} });`,
      })) as { ok: boolean; error?: string };
      assert.equal(refused.ok, false);
      assert.match(refused.error ?? "", /policy deny \(classify\)/);

      const reviewerLike = createCodemodeTool(
        { dataDir: dir, policy },
        { catalog: () => [], coreTools: () => ({}) },
      );
      const hidden = (await runExecute(reviewerLike, {
        action: "run",
        code: `return await tools.classify({ state: "x", questions: {} });`,
      })) as { ok: boolean; error?: string };
      assert.equal(hidden.ok, false);
      assert.match(hidden.error ?? "", /Unknown core tool or server 'classify'/);
    }));
});
