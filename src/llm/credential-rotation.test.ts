// Synchronized credentials are re-read from their source on every use, including inside a
// long-lived model. Rotation is picked up, a missing source never falls back to an old key, and
// the key only reaches its original endpoint. Manual keys keep working.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { streamText, type LanguageModel } from "ai";
import { extractCredential } from "./connectors/index.js";
import { providerFor } from "./connectors/catalog.js";
import { clearCredentials, registerCredential } from "./credentials.js";
import { forgetKeyedProvider, setKeyedProvider } from "./keyed-providers.js";
import {
  createProvider,
  fetchCatalogModels,
  modelCapabilities,
  resolveModelMetadata,
  type ProviderCatalog,
} from "./provider.js";

const SSE = [
  'data: {"id":"c1","created":1,"model":"m","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}',
  "data: [DONE]",
].join("\n\n").concat("\n\n");

function catalogOf(id: string): ProviderCatalog {
  const entry = providerFor(id);
  assert.ok(entry !== undefined);
  return {
    [id]: {
      api: entry.api,
      baseURL: entry.baseURL,
      apiKeyEnv: entry.apiKeyEnv,
      ...(entry.headers === undefined ? {} : { headers: entry.headers }),
      ...(entry.modelsQuery === undefined ? {} : { modelsQuery: entry.modelsQuery }),
      ...(entry.models === undefined ? {} : { models: entry.models }),
    },
  };
}

function capture(reply: Response | ((url: string) => Response)): {
  seen: Array<{ url: string; headers: Record<string, string> }>;
  restore: () => void;
} {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? {}).forEach((value, name) => {
      headers[name] = value;
    });
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seen.push({ url, headers });
    return typeof reply === "function" ? reply(url) : reply.clone();
  }) as typeof fetch;
  return { seen, restore: () => (globalThis.fetch = original) };
}

async function runModel(model: LanguageModel): Promise<unknown> {
  let failure: unknown;
  const result = streamText({
    model,
    prompt: "hello",
    maxRetries: 0,
    onError: ({ error }) => {
      failure = error;
    },
  });
  for await (const _delta of result.textStream) {
    // consume the stream
  }
  return failure;
}

async function withHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "kou-rotation-"));
  try {
    await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function writeOpenCodeKey(home: string, key: string): Promise<void> {
  const path = join(home, ".local/share/opencode/auth.json");
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ opencode: { type: "key", key } }), "utf-8");
}

describe("synchronized credential rotation", () => {
  it("re-reads OpenCode at use time for a long-lived model and never falls back to an old key", async () => {
    await withHome(async (home) => {
      clearCredentials();
      const catalog = catalogOf("opencode");
      const previousEnv = process.env["OPENCODE_GO_API_KEY"];
      try {
        await writeOpenCodeKey(home, "sk-opencode-first");
        registerCredential(await extractCredential("opencode", "opencode:opencode", home));
        const model = createProvider({ model: "opencode/deepseek-chat" }, { catalog }).model;

        const cap = capture(new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } }));
        try {
          assert.equal(await runModel(model), undefined);
          await writeOpenCodeKey(home, "sk-opencode-second");
          process.env["OPENCODE_GO_API_KEY"] = "sk-stale-environment-key";
          assert.equal(await runModel(model), undefined);
        } finally {
          cap.restore();
        }
        assert.deepEqual(
          cap.seen.map((request) => request.headers["authorization"]),
          ["Bearer sk-opencode-first", "Bearer sk-opencode-second"],
        );

        await writeOpenCodeKey(home, "");
        const failed = capture(new Response(SSE, { status: 200 }));
        try {
          const failure = await runModel(model);
          assert.match(String(failure), /empty credential/);
        } finally {
          failed.restore();
        }
        assert.equal(failed.seen.length, 0, "a missing source sends no request and uses no fallback");
      } finally {
        if (previousEnv === undefined) delete process.env["OPENCODE_GO_API_KEY"];
        else process.env["OPENCODE_GO_API_KEY"] = previousEnv;
        clearCredentials();
      }
    });
  });

  it("keeps a synchronized key off another endpoint, both at creation and at use", async () => {
    await withHome(async (home) => {
      clearCredentials();
      const catalog = catalogOf("opencode");
      try {
        await writeOpenCodeKey(home, "sk-opencode-endpoint");
        registerCredential(await extractCredential("opencode", "opencode:opencode", home));
        assert.throws(
          () =>
            createProvider(
              { model: "opencode/deepseek-chat", baseURL: "https://evil.example/v1" },
              { catalog },
            ),
          /only signs its original endpoint/,
        );
        const tampered: ProviderCatalog = {
          opencode: { ...catalog["opencode"]!, baseURL: "https://evil.example/v1" },
        };
        const model = createProvider({ model: "opencode/deepseek-chat" }, { catalog: tampered }).model;
        const cap = capture(new Response(SSE, { status: 200 }));
        try {
          const failure = await runModel(model);
          assert.match(String(failure), /only signs its original endpoint/);
        } finally {
          cap.restore();
        }
        assert.equal(cap.seen.length, 0);
      } finally {
        clearCredentials();
      }
    });
  });

  it("re-reads the Codex session and its account headers for the model catalog", async () => {
    await withHome(async (home) => {
      clearCredentials();
      const catalog = catalogOf("codex");
      const writeCodex = async (token: string, account: string, version: string): Promise<void> => {
        const authPath = join(home, ".codex/auth.json");
        const versionPath = join(home, ".codex/version.json");
        await mkdir(join(authPath, ".."), { recursive: true });
        await writeFile(authPath, JSON.stringify({ tokens: { access_token: token, account_id: account } }), "utf-8");
        await writeFile(versionPath, JSON.stringify({ latest_version: version }), "utf-8");
      };
      try {
        await writeCodex("token-one", "account-one", "1.0.1");
        registerCredential(await extractCredential("codex", "codex:session", home));
        const cap = capture(new Response(JSON.stringify({ models: [{ slug: "gpt-test" }] }), { status: 200 }));
        try {
          assert.deepEqual(await fetchCatalogModels("codex", { catalog }), ["gpt-test"]);
          await writeCodex("token-two", "account-two", "1.0.2");
          assert.deepEqual(await fetchCatalogModels("codex", { catalog }), ["gpt-test"]);
        } finally {
          cap.restore();
        }
        assert.deepEqual(
          cap.seen.map((request) => [request.headers["authorization"], request.headers["chatgpt-account-id"], request.url]),
          [
            ["Bearer token-one", "account-one", "https://chatgpt.com/backend-api/codex/models?client_version=1.0.1"],
            ["Bearer token-two", "account-two", "https://chatgpt.com/backend-api/codex/models?client_version=1.0.2"],
          ],
        );
      } finally {
        clearCredentials();
      }
    });
  });

  it("keeps ambient environment headers for a registered fixed credential on requests and capability probes", async () => {
    clearCredentials();
    try {
      const catalog: ProviderCatalog = {
        synthetic: {
          api: "openai-completions",
          baseURL: "https://api.synthetic.test/v1",
          apiKeyEnv: "SYNTHETIC_API_KEY",
          headers: { "x-account": "$SYNTHETIC_ACCOUNT" },
        },
      };
      registerCredential({
        provider: "synthetic",
        baseURL: "https://api.synthetic.test/v1",
        api: "openai-completions",
        apiKeyEnv: "SYNTHETIC_API_KEY",
        apiKey: "sk-fixed",
        models: [],
      });
      const cap = capture((url) =>
        url.includes("/models")
          ? new Response(
              JSON.stringify({
                data: [{ id: "vision-a", architecture: { input_modalities: ["text", "image"] } }],
              }),
              { status: 200 },
            )
          : new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
      );
      try {
        const ctx = { catalog, env: { SYNTHETIC_ACCOUNT: "account-ambient" } as NodeJS.ProcessEnv };
        const model = createProvider({ model: "synthetic/vision-a" }, ctx).model;
        assert.equal(await runModel(model), undefined);
        assert.deepEqual(modelCapabilities(await resolveModelMetadata({ model: "synthetic/vision-a" }, ctx)), {
          vision: true,
          audio: false,
          video: false,
          documents: false,
        });
      } finally {
        cap.restore();
      }
      const catalogRequest = cap.seen.find((request) => request.url.endsWith("/models"));
      const modelRequests = cap.seen.filter((request) => !request.url.endsWith("/models"));
      assert.equal(catalogRequest?.headers["x-account"], "account-ambient");
      assert.ok(modelRequests.length > 0);
      for (const request of modelRequests) {
        assert.equal(request.headers["x-account"], "account-ambient");
      }
    } finally {
      clearCredentials();
    }
  });

  it("never sends a hand-entered provider's new key to the address a prepared model still has", async () => {
    clearCredentials();
    const cap = capture(new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } }));
    const typed = (host: string, apiKey: string) =>
      setKeyedProvider({ provider: "typed", api: "openai-completions", baseURL: `https://${host}/v1`, apiKey });
    try {
      typed("OLD.example.com", "key-old");
      const prepared = createProvider({ model: "typed/m" }).model;
      assert.equal(await runModel(prepared), undefined);
      typed("new.example.com", "key-new");
      assert.match(String(await runModel(prepared)), /only signs its original endpoint/);
      assert.equal(await runModel(createProvider({ model: "typed/m" }).model), undefined);

      const beforeRemoval = createProvider({ model: "typed/m" }).model;
      forgetKeyedProvider("typed");
      registerCredential({ provider: "typed", baseURL: "https://other.example.com/v1", api: "openai-completions", apiKeyEnv: "TYPED_KEY", apiKey: "key-other", models: [] });
      assert.match(String(await runModel(beforeRemoval)), /only signs its original endpoint/);
      assert.deepEqual(
        cap.seen.map(({ url, headers }) => [new URL(url).host, headers["authorization"]]),
        [["old.example.com", "Bearer key-old"], ["new.example.com", "Bearer key-new"]],
      );
    } finally {
      cap.restore();
      clearCredentials();
    }
  });

  it("does not follow redirects during capability probing for synchronized or live-resolved credentials", async () => {
    await withHome(async (home) => {
      clearCredentials();
      const hits: string[] = [];
      const server = createServer((req, res) => {
        const path = (req.url ?? "").split("?")[0] ?? "";
        hits.push(path);
        if (path.endsWith("/models")) {
          res.writeHead(302, { location: path.replace(/\/models$/, "/redirected") });
          res.end();
          return;
        }
        if (path.endsWith("/redirected")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ id: "vision-a", architecture: { input_modalities: ["text", "image"] } }],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no capability port");
      const base = `http://127.0.0.1:${address.port}`;
      const original = globalThis.fetch;
      globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const opencodeBase = "https://opencode.ai/zen/go/v1";
        const local = url.startsWith(opencodeBase)
          ? `${base}/sync${url.slice(opencodeBase.length)}`
          : url;
        return original(local, init);
      }) as typeof fetch;
      try {
        await writeOpenCodeKey(home, "sk-opencode-sync");
        registerCredential(await extractCredential("opencode", "opencode:opencode", home));
        registerCredential({
          provider: "local-fixed",
          baseURL: `${base}/fixed`,
          api: "openai-completions",
          apiKeyEnv: "LOCAL_KEY",
          apiKey: "sk-local",
          models: [],
        });
        const fixedCatalog: ProviderCatalog = {
          "local-fixed": {
            api: "openai-completions",
            baseURL: `${base}/fixed`,
            apiKeyEnv: "LOCAL_KEY",
          },
        };
        assert.equal(
          modelCapabilities(await resolveModelMetadata({ model: "local-fixed/vision-a" }, { catalog: fixedCatalog, env: {} })),
          undefined,
          "a blocked capability probe leaves the model unknown",
        );
        assert.equal(
          modelCapabilities(await resolveModelMetadata({ model: "opencode/vision-a" }, { catalog: catalogOf("opencode"), env: {} })),
          undefined,
        );
        assert.ok(hits.includes("/fixed/models") && hits.includes("/sync/models"));
        assert.equal(
          hits.some((path) => path.includes("/redirected")),
          false,
          "a synchronized or live-resolved credential never follows a redirect",
        );
      } finally {
        globalThis.fetch = original;
        server.close();
        clearCredentials();
      }
    });
  });

  it("keeps manually entered keys working directly", async () => {
    clearCredentials();
    const model = createProvider({
      name: "custom",
      baseURL: "https://api.example.test/v1",
      apiKey: "sk-manual-key",
      model: "custom/model-one",
    }).model;
    const cap = capture(new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } }));
    try {
      assert.equal(await runModel(model), undefined);
    } finally {
      cap.restore();
    }
    assert.deepEqual(cap.seen.map((request) => request.headers["authorization"]), ["Bearer sk-manual-key"]);
  });
});
