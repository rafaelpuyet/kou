import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectorSourceRefs,
  persistProviderEntry,
  persistProviderSource,
  persistedProviderSources,
  pruneRemovedConnectorEntries,
  readOriginSources,
  removeProviderEntry,
  removeProviderSource,
} from "./index.js";
import { providerFor } from "./catalog.js";
import { testCredential } from "./probe.js";
import { clearCredentials, hasCredentialSource, registerCredential } from "../credentials.js";

describe("the provider entry in the installation", () => {
  it("declares the address and dialect without a key, and unknown sources return no entry", () => {
    const entry = providerFor("codex");
    assert.deepEqual([entry?.api, entry?.baseURL, entry?.apiKeyEnv], ["openai-responses", "https://chatgpt.com/backend-api/codex", "OPENAI_ACCESS_TOKEN"]);
    assert.ok(!JSON.stringify(entry).includes("apiKey\""), "the entry carries no key");
    assert.equal(providerFor("xiaomi-mimo"), undefined);
    assert.equal(providerFor("mimo"), undefined);
  });

  it("is saved in providers.json without the label and without touching other entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kou-providers-"));
    try {
      await writeFile(join(dir, "providers.json"), JSON.stringify({ openai: { baseURL: "", api: "openai-completions", apiKeyEnv: "OPENAI_API_KEY" } }));
      assert.equal(
        persistProviderEntry("codex", dir, [], { connector: "codex", source: "codex:session" }).wrote,
        true,
      );
      const written = JSON.parse(await readFile(join(dir, "providers.json"), "utf-8"));
      assert.equal(written.codex.api, "openai-responses");
      assert.equal(written.codex.label, undefined, "the label belongs to the app, not the file");
      assert.deepEqual(written.codex.source, { connector: "codex", source: "codex:session" });
      assert.deepEqual(persistedProviderSources(dir), [
        { provider: "codex", connector: "codex", source: "codex:session" },
      ]);
      assert.ok(written.openai !== undefined, "what was already there is preserved");
      assert.equal(persistProviderEntry("mimo", dir).wrote, false);
      assert.equal(removeProviderEntry("codex", dir).removed, true);
      const after = JSON.parse(await readFile(join(dir, "providers.json"), "utf-8"));
      assert.equal(after.codex, undefined);
      assert.ok(after.openai !== undefined, "removing one provider keeps the others");
      assert.deepEqual(persistedProviderSources(dir), []);
      assert.equal(removeProviderEntry("codex", dir).removed, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a copy of an invalid providers.json before writing a new entry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kou-providers-invalid-"));
    try {
      const broken = '{ "openai": { "baseURL": "https://example.com/v1" }, }';
      await writeFile(join(dir, "providers.json"), broken);
      assert.equal(persistProviderEntry("codex", dir).wrote, true);
      assert.equal(await readFile(join(dir, "providers.json.invalid.bak"), "utf-8"), broken);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stores imported source references under the data directory and re-registers them on a fresh boot", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "kou-connectors-data-"));
    const cwd = await mkdtemp(join(tmpdir(), "kou-connectors-cwd-"));
    try {
      await writeFile(
        join(cwd, "providers.json"),
        JSON.stringify({
          legacy: {
            api: "openai-completions",
            baseURL: "https://legacy.example/v1",
            apiKeyEnv: "LEGACY_KEY",
            source: { connector: "opencode", source: "opencode:legacy" },
          },
        }),
      );
      const blocked = join(cwd, "blocked");
      await writeFile(blocked, "not a directory");
      const ref = { connector: "codex", source: "codex:session" };
      assert.equal(
        persistProviderEntry("codex", blocked, [], ref).wrote,
        false,
        "a failing providers.json write does not throw",
      );
      assert.equal(persistProviderSource("codex", ref, dataDir).wrote, true);
      assert.equal(
        persistProviderSource("openai", { connector: "opencode", source: "opencode:opencode" }, dataDir).wrote,
        true,
      );
      assert.equal(persistProviderSource("codex", ref, dataDir).wrote, true, "the same reference is idempotent");
      const stored = JSON.parse(await readFile(join(dataDir, "connector-sources.json"), "utf-8"));
      assert.deepEqual(stored, {
        codex: { connector: "codex", source: "codex:session" },
        openai: { connector: "opencode", source: "opencode:opencode" },
      });
      const secret = "sk-synthetic-never-stored";
      clearCredentials();
      try {
        const sources = await readOriginSources({
          dataDir,
          cwd,
          env: { KOU_CONNECTOR_SOURCES: "codex:extra,claude:session" } as NodeJS.ProcessEnv,
          extract: async (connector, source) => ({
            provider: connector === "codex" ? "codex" : "openai",
            baseURL: "https://api.example.test/v1",
            api: "openai-completions",
            apiKeyEnv: "API_KEY",
            apiKey: secret,
            models: [],
            source: { connector, source },
          }),
        });
        assert.deepEqual(
          sources.map((origin) => origin.source).sort(),
          ["codex:extra", "codex:session", "opencode:legacy", "opencode:opencode"],
        );
        for (const origin of sources) {
          if (origin.credential !== undefined) registerCredential(origin.credential);
        }
        assert.equal(hasCredentialSource("codex"), true);
        assert.equal(hasCredentialSource("openai"), true);
      } finally {
        clearCredentials();
      }
      const fileText = await readFile(join(dataDir, "connector-sources.json"), "utf-8");
      assert.equal(fileText.includes(secret), false);
      assert.equal(fileText.includes("apiKey"), false);
      assert.equal(removeProviderSource("codex", dataDir).removed, true);
      assert.equal(removeProviderSource("codex", dataDir).removed, false);
      const after = JSON.parse(await readFile(join(dataDir, "connector-sources.json"), "utf-8"));
      assert.deepEqual(Object.keys(after), ["openai"]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("prunes persisted entries of retired connectors with a backup and leaves current ones intact", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "kou-prune-data-"));
    const cwd = await mkdtemp(join(tmpdir(), "kou-prune-cwd-"));
    try {
      const originalProviders = {
        manual: { api: "openai-completions", baseURL: "https://manual.example/v1", apiKeyEnv: "MANUAL_KEY" },
        codex: {
          api: "openai-responses",
          baseURL: "https://chatgpt.com/backend-api/codex",
          apiKeyEnv: "OPENAI_ACCESS_TOKEN",
          source: { connector: "codex", source: "codex:session" },
        },
        "grok-cli": {
          api: "openai-responses",
          baseURL: "https://cli.example/v1",
          apiKeyEnv: "GROK_SESSION_TOKEN",
          source: { connector: "grok", source: "grok:session" },
        },
        antigravity: {
          api: "openai-completions",
          baseURL: "https://cloud.example",
          apiKeyEnv: "ANTIGRAVITY_TOKEN",
          source: { connector: "antigravity", source: "antigravity:session" },
        },
        anthropic: {
          api: "anthropic-messages",
          baseURL: "https://api.anthropic.com/v1",
          apiKeyEnv: "ANTHROPIC_API_KEY",
          source: { connector: "claude", source: "claude:session" },
        },
      };
      const originalSources = {
        codex: { connector: "codex", source: "codex:session" },
        openai: { connector: "opencode", source: "opencode:opencode" },
        "grok-cli": { connector: "grok", source: "grok:session" },
        antigravity: { connector: "antigravity", source: "antigravity:session" },
        anthropic: { connector: "claude", source: "claude:session" },
      };
      const providersPath = join(cwd, "providers.json");
      const sourcesPath = join(dataDir, "connector-sources.json");
      await writeFile(providersPath, JSON.stringify(originalProviders, null, 2));
      await writeFile(sourcesPath, JSON.stringify(originalSources, null, 2));

      assert.deepEqual(
        pruneRemovedConnectorEntries(cwd, dataDir).sort(),
        [providersPath, sourcesPath].sort(),
      );
      const providers = JSON.parse(await readFile(providersPath, "utf-8"));
      assert.deepEqual(Object.keys(providers).sort(), ["codex", "manual"]);
      const sources = JSON.parse(await readFile(sourcesPath, "utf-8"));
      assert.deepEqual(sources, {
        codex: { connector: "codex", source: "codex:session" },
        openai: { connector: "opencode", source: "opencode:opencode" },
      });
      assert.deepEqual(JSON.parse(await readFile(`${providersPath}.bak`, "utf-8")), originalProviders);
      assert.deepEqual(JSON.parse(await readFile(`${sourcesPath}.bak`, "utf-8")), originalSources);
      assert.deepEqual(pruneRemovedConnectorEntries(cwd, dataDir), [], "a second run changes nothing");

      assert.deepEqual(
        connectorSourceRefs(dataDir, cwd, {
          KOU_CONNECTOR_SOURCES: "claude:session,codex:session,unknown:x",
        } as NodeJS.ProcessEnv),
        ["codex:session", "opencode:opencode"],
      );

      const failureDir = await mkdtemp(join(tmpdir(), "kou-prune-fail-"));
      try {
        const failedPath = join(failureDir, "providers.json");
        await writeFile(failedPath, JSON.stringify(originalProviders));
        await mkdir(`${failedPath}.bak`);
        assert.deepEqual(pruneRemovedConnectorEntries(failureDir, dataDir), []);
        assert.deepEqual(JSON.parse(await readFile(failedPath, "utf-8")), originalProviders);
      } finally {
        await rm(failureDir, { recursive: true, force: true });
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("credential probing", () => {
  const credential = {
    provider: "codex",
    baseURL: "https://chatgpt.com/backend-api/codex",
    api: "openai-responses",
    apiKeyEnv: "OPENAI_ACCESS_TOKEN",
    apiKey: "secret-token",
    models: [],
    env: { CHATGPT_ACCOUNT_ID: "acct" },
  };
  const stubFetch = (reply: (url: string) => Response) => {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => reply(String(input))) as typeof fetch;
    return () => (globalThis.fetch = original);
  };

  it("says why when the provider has no known address or publishes no models", async () => {
    const unknown = await testCredential({ ...credential, provider: "mimo" });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error ?? "", /does not know this provider's address/);
    const restore = stubFetch(() => new Response("nope", { status: 500 }));
    try {
      const result = await testCredential(credential);
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /published no models/);
      assert.equal(result.model, "");
    } finally {
      restore();
    }
  });

  it("shows a provider rejection with its own reason and the tested model", async () => {
    const restore = stubFetch((url) =>
      url.includes("/models")
        ? new Response(JSON.stringify({ models: [{ slug: "gpt-6.3-astra" }] }), { status: 200 })
        : new Response(JSON.stringify({ error: { message: "model_not_in_accessible_catalog" } }), { status: 400 }),
    );
    try {
      const result = await testCredential(credential);
      assert.equal(result.ok, false);
      assert.equal(result.model, "gpt-6.3-astra", "the tested model is reported");
      assert.match(result.error ?? "", /model_not_in_accessible_catalog/);
    } finally {
      restore();
    }
  });

  it("refuses redirects when probing a synchronized credential", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      const path = (req.url ?? "").split("?")[0] ?? "";
      hits.push(path);
      if (path === "/models") {
        res.writeHead(302, { location: "/redirected-models" });
        res.end();
        return;
      }
      if (path === "/responses") {
        res.writeHead(302, { location: "/redirected-responses" });
        res.end();
        return;
      }
      if (path === "/redirected-models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ slug: "gpt-test" }] }));
        return;
      }
      res.writeHead(500);
      res.end("unexpected redirect target");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no probe port");
    const base = `http://127.0.0.1:${address.port}`;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const prefix = "https://chatgpt.com/backend-api/codex";
      const local = url.startsWith(prefix) ? `${base}${url.slice(prefix.length)}` : url;
      return original(local, init);
    }) as typeof fetch;
    try {
      const result = await testCredential({
        ...credential,
        models: ["gpt-test"],
        source: { connector: "codex", source: "codex:session" },
      });
      assert.equal(result.ok, false);
      assert.ok(hits.includes("/models"), "the catalog was requested");
      assert.equal(
        hits.some((path) => path.startsWith("/redirected")),
        false,
        "a synchronized credential never follows a redirect",
      );
    } finally {
      globalThis.fetch = original;
      server.close();
    }
  });
});
