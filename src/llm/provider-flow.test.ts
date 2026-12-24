// The provider request: gateway, plans, credentials, catalog, capabilities and responses dialect.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { withProviderSessionKey, withRunScope } from "../tools/run-scope.js";
import { classifyTurnError } from "../gateway/turn-error.js";
import { streamOnce } from "./connectors/probe.js";
import { clearCredentials, registerCredential } from "./credentials.js";
import { createProvider, currentProviderSessionKey, fetchCatalog, fetchCatalogModels, modelCapabilities, opencodeFetch, resolveModelCapabilities, resolveProviderPlan, responsesFetch } from "./provider.js";

interface Captured { headers: Record<string, string>; body: string; }

function capture(reply: Response | ((body: string) => Response)): { seen: Captured[]; restore: () => void } {
  const seen: Captured[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: { headers?: unknown; body?: unknown }) => {
    const headers: Record<string, string> = {};
    new Headers((init?.headers ?? {}) as HeadersInit).forEach((value, name) => { headers[name] = value; });
    const body = typeof init?.body === "string" ? init.body : "";
    seen.push({ headers, body });
    return typeof reply === "function" ? reply(body) : reply.clone();
  }) as typeof fetch;
  return { seen, restore: () => (globalThis.fetch = original) };
}

const SSE = [
  'data: {"id":"c1","created":1,"model":"m","choices":[{"delta":{"reasoning_content":"thinking "}}]}',
  'data: {"choices":[{"delta":{"content":"hello"}}]}',
  'data: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}]}',
  "data: [DONE]",
  "",
].join("\n");

describe("the request to OpenCode's gateway", () => {
  it("reaches Zen as this product, without the client identity or tools that belong to Go", async () => {
    const cap = capture(new Response("{}", { status: 200 }));
    try {
      for (const base of ["https://opencode.ai/inference/openai/v1", "https://opencode.ai/zen/v1"]) {
        const send = opencodeFetch(base)!;
        const request = () => withRunScope({ sendRef: { used: false, silent: false }, chatSessionId: "chat-1" }, () =>
          send(`${base}/chat/completions`, {
            method: "POST",
            headers: { authorization: "Bearer synthetic", "user-agent": "sdk/1" },
            body: JSON.stringify({ model: "deepseek-x", stream: true, messages: [{ role: "assistant", content: "", tool_calls: [{ id: "t1" }] }] }),
          }));
        cap.seen.length = 0;
        await request();
        await request();
        const [first, second] = cap.seen;
        assert.match(first!.headers["user-agent"] ?? "", /^kou\/\d/);
        assert.deepEqual([first!.headers["x-opencode-client"], first!.headers["x-opencode-project"]], [undefined, undefined]);
        assert.match(first!.headers["x-opencode-session"] ?? "", /^ses_/);
        assert.equal(first!.headers["x-opencode-session"], second!.headers["x-opencode-session"]);
        const body = JSON.parse(first!.body) as { tools?: unknown; messages: Array<Record<string, unknown>> };
        assert.deepEqual([body.tools, body.messages[0]!["reasoning_content"]], [undefined, "[reasoning not retained for this turn]"]);
      }
    } finally {
      cap.restore();
    }
  });

  it("says why Zen refused a free model and does not wait for it, but still waits for a real limit", async () => {
    const answer = async (type: string, message: string) => {
      const cap = capture(Response.json({ type: "error", error: { type, message } }, { status: 429 }));
      try {
        const catalog = { "opencode-zen": { api: "openai-completions", baseURL: "https://opencode.ai/inference/openai/v1", apiKeyEnv: "K" } };
        const { model } = createProvider({ model: "opencode-zen/big-pickle" }, { catalog: catalog as never, env: { K: "synthetic" }, useRegistry: false });
        const { code, retryable, actions } = classifyTurnError(new Error((await streamOnce(model)).error));
        const status = (await opencodeFetch("https://opencode.ai/zen/v1")!("https://opencode.ai/zen/v1/chat/completions", { method: "POST" })).status;
        return [code, retryable, actions, status];
      } finally {
        cap.restore();
      }
    };
    assert.deepEqual(await answer("FreeUsageLimitError", "Free usage limit reached. Free models work in OpenCode"), ["free_model", false, ["model"], 400]);
    assert.deepEqual(await answer("RateLimitError", "Rate limit exceeded"), ["rate_limit", true, ["retry", "model"], 429]);
  });

  it("carries client identity, supplies tools, refuses finished answers and replays DeepSeek reasoning", async () => {
    const cap = capture((body) => body.includes('"stream":true') && !body.includes('"messages"')
      ? new Response("{}", { status: 200 })
      : body.includes("deepseek")
        ? new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } })
        : new Response("{}", { status: 200 }));
    let message = "";
    let plainStatus = 0;
    try {
      const send = opencodeFetch("https://opencode.ai/zen/go/v1")!;
      await send("https://opencode.ai/zen/go/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hello" }] }),
      });
      const pinned = opencodeFetch("https://opencode.ai/zen/go/v1", { "x-opencode-client": "mine" })!;
      await pinned("https://opencode.ai/zen/go/v1/chat/completions", { method: "POST", body: '{"stream":true}' });
      const finished = await send("https://opencode.ai/zen/go/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] }),
      });
      plainStatus = finished.status;
      message = ((await finished.json()) as { error?: { message?: string } }).error?.message ?? "";
      const history = [
        { role: "user", content: "read the file" },
        { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "t1", content: "hello" },
      ];
      for (const model of ["deepseek-v4.1-flash-free", "glm-5.3-flash-free"]) {
        await send("https://opencode.ai/zen/go/v1/chat/completions", { method: "POST", body: JSON.stringify({ model, messages: history, stream: true }) });
      }
    } finally {
      cap.restore();
    }
    const [first, second] = cap.seen;
    assert.deepEqual([first!.headers["x-opencode-client"], first!.headers["x-opencode-project"], second!.headers["x-opencode-client"]], ["cli", "global", "mine"]);
    assert.match(first!.headers["x-opencode-session"] ?? "", /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    assert.match(first!.headers["user-agent"] ?? "", /^opencode\//);
    assert.deepEqual(
      (JSON.parse(first!.body) as { tools?: Array<{ function: { name: string } }> }).tools?.map((x) => x.function.name),
      ["bash", "edit", "glob", "grep", "read", "write"],
    );
    assert.deepEqual([plainStatus, message], [400, "non-streaming request: this product always streams"]);
    const deepseek = JSON.parse(cap.seen[2]!.body) as { messages: Array<Record<string, unknown>> };
    assert.deepEqual([deepseek.messages[0]!["reasoning_content"], deepseek.messages[1]!["reasoning_content"]], [undefined, "[reasoning not retained for this turn]"]);
    assert.equal((JSON.parse(cap.seen[3]!.body) as { messages: Array<Record<string, unknown>> }).messages[1]!["reasoning_content"], undefined);
    assert.equal(opencodeFetch("https://api.openai.com/v1"), undefined);
    assert.equal(opencodeFetch("not a url"), undefined);
  });

  it("keeps one gateway session per chat, routine and worker so the prefix cache is reused", async () => {
    const cap = capture(new Response("{}", { status: 200 }));
    try {
      const send = opencodeFetch("https://opencode.ai/zen/go/v1")!;
      const request = (): Promise<Response> => send("https://opencode.ai/zen/go/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      const base = { sendRef: { used: false, silent: false } };
      const ids: string[] = [];
      await withRunScope({ ...base, chatSessionId: "chat-1" }, async () => {
        await request();
        await request();
      });
      ids.push(cap.seen[0]!.headers["x-opencode-session"]!, cap.seen[1]!.headers["x-opencode-session"]!);
      await withRunScope({ ...base, chatSessionId: "chat-2" }, () => request());
      ids.push(cap.seen[2]!.headers["x-opencode-session"]!);
      await withRunScope({ ...base, chatSessionId: "chat-1", routineName: "daily" }, () => request());
      ids.push(cap.seen[3]!.headers["x-opencode-session"]!);
      await withRunScope({ ...base, chatSessionId: "chat-1", worker: true }, () => request());
      ids.push(cap.seen[4]!.headers["x-opencode-session"]!);
      assert.equal(ids[0], ids[1], "the same chat keeps its identity across requests");
      assert.equal(new Set(ids).size, 4, "chat, routine and worker each get their own identity");
      const chatId = (authorization: string) => withRunScope({ ...base, chatSessionId: "chat-1" }, async () => {
        const fresh = opencodeFetch("https://opencode.ai/zen/go/v1")!;
        await fresh("https://opencode.ai/zen/go/v1/chat/completions", { method: "POST", headers: { authorization }, body: '{"stream":true}' });
        return cap.seen.at(-1)!.headers["x-opencode-session"]!;
      });
      const stable = await chatId("Bearer synthetic-a");
      assert.match(stable, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
      assert.equal(stable, "ses_484a0de24ffejPnKCD7YMuMgI3", "a pinned value: a restart must not change the identity");
      assert.notEqual(await chatId("Bearer synthetic-b"), stable, "each account has its own identities");
    } finally {
      cap.restore();
    }
  });

  it("lets explicit background work share a stable gateway session without changing its run identity", async () => {
    const cap = capture(new Response("{}", { status: 200 }));
    try {
      const send = opencodeFetch("https://opencode.ai/zen/go/v1")!;
      const request = (): Promise<Response> => send("https://opencode.ai/zen/go/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      const base = { sendRef: { used: false, silent: false } };
      let inside: string | undefined;
      await withRunScope({ ...base, chatSessionId: "chat-explicit" }, () => request());
      await withProviderSessionKey("review:chat-explicit", () => {
        inside = currentProviderSessionKey();
        return request();
      });
      await withProviderSessionKey("review:chat-explicit", () => request());
      await withRunScope({ ...base, chatSessionId: "chat-explicit" }, () =>
        withProviderSessionKey("worker:session-explicit", () => request()));
      await withRunScope({ ...base, chatSessionId: "chat-explicit" }, () => request());
      const ids = cap.seen.map((entry) => entry.headers["x-opencode-session"]!);
      assert.equal(inside, "review:chat-explicit", "the explicit key is visible to background work without a parent scope");
      assert.equal(ids[1], ids[2], "separate background calls with the same explicit key share one identity");
      assert.notEqual(ids[1], ids[0], "the explicit key does not collapse into the chat identity");
      assert.notEqual(ids[3], ids[0], "an explicit worker key wins over the chat fallback");
      assert.equal(ids[4], ids[0], "without an explicit key the chat identity stays unchanged");
    } finally {
      cap.restore();
    }
  });

  it("resolves catalog prefixes, responses dialect with env headers, and slash model ids", () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-catalog-"));
    try {
      writeFileSync(join(dir, "providers.json"), JSON.stringify({
        "opencode-free": { api: "openai-completions", baseURL: "https://opencode.ai/zen/go/v1", apiKeyEnv: "OPENCODE_ZEN_API_KEY" },
        codex: {
          api: "openai-responses",
          baseURL: "https://chatgpt.com/backend-api/codex",
          apiKeyEnv: "OPENAI_ACCESS_TOKEN",
          headers: { originator: "codex_cli_rs", "chatgpt-account-id": "$CHATGPT_ACCOUNT_ID" },
        },
      }));
      const plan = resolveProviderPlan({ model: "opencode-free/deepseek-v4.1-flash-free" }, { catalogCwd: dir });
      assert.deepEqual([plan.baseURL, plan.modelId, plan.apiKeyEnv], ["https://opencode.ai/zen/go/v1", "deepseek-v4.1-flash-free", "OPENCODE_ZEN_API_KEY"]);
      const codex = resolveProviderPlan(
        { model: "codex/gpt-6.3-astra" },
        { catalogCwd: dir, env: { OPENAI_ACCESS_TOKEN: "t", CHATGPT_ACCOUNT_ID: "acct-1" } as NodeJS.ProcessEnv },
      );
      assert.equal(codex.kind, "openai-responses");
      assert.deepEqual(codex.headers, { originator: "codex_cli_rs", "chatgpt-account-id": "acct-1" });
      const bare = resolveProviderPlan({ model: "codex/gpt-6.3-astra" }, { catalogCwd: dir, env: {} as NodeJS.ProcessEnv });
      assert.deepEqual(bare.headers, { originator: "codex_cli_rs" });
      const manual = resolveProviderPlan({ name: "openai-compatible", baseURL: "http://127.0.0.1:1234/v1", apiKey: "k", model: "meta-llama/llama-3" });
      assert.equal(manual.modelId, "meta-llama/llama-3", "the model keeps its own slash");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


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
        await resolveModelCapabilities({ model: "local/vision-a" }, ctx),
        { vision: true, audio: true, video: false, documents: false },
      );
      assert.equal(
        await resolveModelCapabilities({ model: "local/text-b" }, ctx),
        undefined,
        "listed without metadata is unknown, not text-only",
      );
    } finally {
      modalities.restore();
    }
    const failed = capture(new Response("nope", { status: 500 }));
    try {
      assert.equal(await resolveModelCapabilities({ model: "local/vision-a" }, ctx), undefined);
      assert.equal(failed.seen.length, 3, "the catalog lookup retries a failing endpoint a short number of times");
    } finally {
      failed.restore();
    }
  });
});

describe("the responses dialect and credentials", () => {
  const catalog = {
    codex: {
      api: "openai-responses",
      baseURL: "https://chatgpt.com/backend-api/codex",
      apiKeyEnv: "OPENAI_ACCESS_TOKEN",
      headers: { originator: "codex_cli_rs", "chatgpt-account-id": "$CHATGPT_ACCOUNT_ID" },
    },
    deepseek: { api: "openai-completions", baseURL: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY" },
  } as const;
  const ctx = { catalog: catalog as never, env: {} as NodeJS.ProcessEnv };

  it("sets store: false on subscription calls and signs each provider with its own credential", async () => {
    const cap = capture(new Response("{}", { status: 200 }));
    try {
      const send = responsesFetch("https://chatgpt.com/backend-api/codex", { originator: "codex_cli_rs" })!;
      await send("https://chatgpt.com/backend-api/codex/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.3-astra", input: [], store: true }),
      });
      const sent = JSON.parse(cap.seen[0]!.body) as Record<string, unknown>;
      assert.deepEqual([sent["store"], sent["model"], cap.seen[0]!.headers["originator"]], [false, "gpt-6.3-astra", "codex_cli_rs"]);
    } finally {
      cap.restore();
    }
    clearCredentials();
    try {
      registerCredential({ provider: "codex", baseURL: "https://chatgpt.com/backend-api/codex", api: "openai-responses", apiKeyEnv: "OPENAI_ACCESS_TOKEN", apiKey: "session-of-codex", models: [], env: { CHATGPT_ACCOUNT_ID: "acct-1" } });
      registerCredential({ provider: "deepseek", baseURL: "https://api.deepseek.com/v1", api: "openai-completions", apiKeyEnv: "DEEPSEEK_API_KEY", apiKey: "key-of-deepseek", models: [] });
      const codex = resolveProviderPlan({ model: "codex/gpt-6.3-astra" }, ctx);
      assert.deepEqual([codex.apiKey, codex.headers?.["chatgpt-account-id"]], ["session-of-codex", "acct-1"]);
      assert.equal(resolveProviderPlan({ model: "deepseek/deepseek-chat" }, ctx).apiKey, "key-of-deepseek", "the backup uses its own key");
      clearCredentials();
      assert.equal(resolveProviderPlan({ model: "deepseek/deepseek-chat" }, ctx).apiKey, "");
    } finally {
      clearCredentials();
    }
  });
});
