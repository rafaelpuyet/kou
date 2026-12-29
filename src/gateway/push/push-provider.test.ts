import { it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { AppBase } from "../../app/app-bootstrap.js";
import { createCatalogHandlers } from "../../app/models/app-catalog.js";
import { createModelsSubsystem } from "../../app/models/app-models.js";
import { defaults } from "../../config/schema.js";
import { createHandleTurn } from "../../app/turn/turn.js";
import { clearCredentials } from "../../llm/credentials.js";
import { takeKeyedProvidersFromEnv } from "../../llm/keyed-providers.js";
import { normalizeModelProfiles } from "../../llm/model-profiles.js";
import { withDir, withEnv } from "../../testing/toolkit.js";
import { auth, post, providerSettings, rig } from "../push-test-helpers.js";

it("rejects legacy provider and model settings over HTTP without writing credentials", () =>
  withDir("kou-push-provider-settings-", async (dir) => {
    const first = await rig(dir, { dataDir: dir, settings: providerSettings(dir) });
    try {
      const initial = (await (
        await fetch(`${first.base}/settings`, { headers: auth(first.token) })
      ).json()) as Record<string, unknown>;
      assert.equal("provider" in initial, false, "global provider settings are gone");
      assert.equal("model" in initial, false, "global model settings are gone");

      const refused = await post(
        first.base,
        "/settings",
        {
          provider: {
            name: "custom",
            baseURL: "https://api.example.test/v1",
            apiKey: "sk-provider-secret",
          },
          model: "oc-go/other",
        },
        first.token,
      );
      assert.equal(refused.status, 400);
      const body = (await refused.json()) as { error: string };
      assert.equal(body.error.includes("sk-provider-secret"), false, "the key never appears in errors");
      assert.equal(existsSync(join(dir, "provider.json")), false, "no legacy provider choice file is written");

      const untouched = (await (
        await fetch(`${first.base}/settings`, { headers: auth(first.token) })
      ).json()) as Record<string, unknown>;
      assert.deepEqual(untouched, initial, "a rejected patch changes nothing");
    } finally {
      first.close();
    }
  }));

it("asks a linked provider's model for a real answer with the saved credential", () =>
  withDir("kou-push-model-test-", async (dir) => {
    const keys = new Set<string | undefined>();
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const upstream = createServer((req, res) => {
      let body = "";
      req.on("data", (part) => { body += String(part); });
      req.on("end", () => {
        keys.add(req.headers.authorization);
        const { model } = JSON.parse(body) as { model: string };
        if (model === "closed") {
          res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "No access to this model" } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (model === "talker") res.write(chunk({ content: "ok" }, "stop"));
        if (model === "thinker") res.write(chunk({ reasoning_content: "Let me think" }, "length"));
        if (model === "silent") res.write(chunk({ content: "" }, "stop"));
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
    const baseURL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    await writeFile(join(dir, "providers.json"), JSON.stringify({ linked: { api: "openai-completions", baseURL, apiKeyEnv: "LINKED_KEY" } }));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await withEnv({ LINKED_KEY: "synthetic-key", PROVIDER: undefined, BASE_URL: undefined, API_KEY: undefined }, async () => {
        const base = { config: { ...defaults, dataDir: dir }, dataDir: dir, state: { catalogCache: null } } as unknown as AppBase;
        const app = await rig(dir, { dataDir: dir, providers: createCatalogHandlers({ base, models: createModelsSubsystem(base) }).providers });
        const ask = async (model: string, provider = "linked") => {
          const response = await post(app.base, "/providers/probe", { provider, model }, app.token);
          const { ms: _, ...result } = (await response.json()) as Record<string, unknown>;
          return result;
        };
        try {
          assert.deepEqual(await ask("talker"), { ok: true, model: "linked/talker" });
          assert.deepEqual(await ask("linked/thinker"), { ok: true, model: "linked/thinker" }, "thinking until the limit is an answer");
          assert.deepEqual(await ask("silent"), { ok: false, model: "linked/silent", error: "the provider replied empty" });
          assert.deepEqual(await ask("closed"), { ok: false, model: "linked/closed", error: "No access to this model" });
          assert.equal((await ask("any", "missing"))["ok"], false, "an unknown provider is a failed test");
          assert.deepEqual([...keys], ["Bearer synthetic-key"]);
        } finally {
          app.close();
        }
      });
    } finally {
      process.chdir(cwd);
      upstream.close();
    }
  }));

interface Asked { authorization: string | undefined; model?: string }

/** A provider that lists its models and answers, or fails, every chat. */
async function fakeProvider(models: string[], status = 200) {
  const asked: Asked[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (part) => { body += String(part); });
    req.on("end", () => {
      const authorization = req.headers.authorization;
      if (req.url === "/v1/models") {
        asked.push({ authorization });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: models.map((id) => ({ id })) }));
        return;
      }
      asked.push({ authorization, model: (JSON.parse(body) as { model: string }).model });
      if (status !== 200) {
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "down" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: { content: "answered" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { asked, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => server.close() };
}

type Listed = { name: string; origin: string; label?: string; models: Array<{ id: string; custom?: boolean }> };

/** An installation in its own folder; `start` opens it as a restart would, with the providers its computer hands over. */
async function installation(env: Record<string, string | undefined>, run: (start: (keyed?: unknown[]) => Promise<{
  models: ReturnType<typeof createModelsSubsystem>;
  send: (method: string, path: string, body: unknown, as?: "host" | "device") => Promise<{ status: number; text: string }>;
  listed: () => Promise<Listed[]>;
  close: () => void;
}>, dir: string) => Promise<void>): Promise<void> {
  await withDir("kou-push-keyed-", async (dir) => {
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await withEnv({ PROVIDER: undefined, BASE_URL: undefined, API_KEY: undefined, OPENCODE_GO_API_KEY: undefined, ...env }, () => run(async (keyed = []) => {
        clearCredentials();
        const childVisible: NodeJS.ProcessEnv = { KOU_PROVIDERS: JSON.stringify(keyed) };
        takeKeyedProvidersFromEnv(childVisible);
        assert.deepEqual(childVisible, {}, "the keys leave the environment");
        const base = { config: { ...defaults, dataDir: dir }, dataDir: dir, state: { catalogCache: null } } as unknown as AppBase;
        const models = createModelsSubsystem(base);
        const { catalog, providers } = createCatalogHandlers({ base, models });
        const app = await rig(dir, { dataDir: dir, catalog, providers });
        const hostToken = readFileSync(join(dir, "push", "host-admin.token"), "utf8").trim();
        return {
          models, close: app.close,
          send: async (method, path, body, as = "device") => {
            const response = await fetch(`${app.base}${path}`, {
              method, headers: { "content-type": "application/json", ...(as === "host" ? { "x-kou-host-token": hostToken } : auth(app.token)) },
              body: JSON.stringify(body),
            });
            return { status: response.status, text: await response.text() };
          },
          listed: async () => ((await (await fetch(`${app.base}/models`, { headers: auth(app.token) })).json()) as { providers: Listed[] }).providers,
        };
      }, dir));
    } finally {
      clearCredentials();
      process.chdir(cwd);
    }
  });
}

it("answers with two hand-entered providers at once, each with its own key and address, and only their computer changes them", async () => {
  const main = await fakeProvider(["m"], 503);
  const backup = await fakeProvider(["vendor/b"]);
  const local = await fakeProvider(["free"]);
  try {
    await installation({ KOU_RETRY_BACKOFF_MS: "1", KOU_MAX_CONTINUATIONS: "1" }, async (start, dir) => {
      const app = await start([{ provider: "custom-main", label: "Main", baseURL: main.baseURL, apiKey: "synthetic-main" }, { provider: "broken" }]);
      try {
        const entry = { provider: "custom-backup", baseURL: backup.baseURL, apiKey: "synthetic-backup" };
        assert.equal((await app.send("PUT", "/providers/keyed", entry)).status, 403, "a paired device cannot set a key");
        const saved = await app.send("PUT", "/providers/keyed", entry, "host");
        assert.deepEqual([saved.status, saved.text.includes("synthetic-backup")], [200, false]);
        await app.send("PUT", "/providers/keyed", { provider: "custom-local", baseURL: local.baseURL, apiKey: "" }, "host");
        assert.deepEqual((await app.listed()).map(({ name, origin, label, models }) => [name, origin, label, models.map(({ id }) => id)]), [
          ["custom-main", "key", "Main", ["custom-main/m"]],
          ["custom-backup", "key", undefined, ["custom-backup/vendor/b"]],
          ["custom-local", "key", undefined, ["custom-local/free"]],
        ]);

        await app.models.replaceModelProfiles(normalizeModelProfiles({ default: {
          name: "Default", primary: { provider: "custom-main", model: "m" }, fallback: { provider: "custom-backup", model: "vendor/b" },
        } }));
        const reply = await createHandleTurn({
          config: { ...defaults, dataDir: dir }, dataDir: dir, skillsDirs: [], memoryLimits: { user: 1375, memory: 2200 }, systemChannel: "test",
          tools: {}, createProviderFor: app.models.createProviderFor, resolveModel: (ctx) => app.models.resolveModel(ctx),
        })("hello", { user: "me", signal: new AbortController().signal });
        assert.equal(reply.text, "answered");
        assert.match((await app.send("POST", "/providers/probe", { provider: "custom-local", model: "free" })).text, /"ok":true/);
        const seen = (asked: Asked[]) => [[...new Set(asked.map(({ authorization }) => authorization))], [...new Set(asked.map(({ model }) => model).filter(Boolean))]];
        assert.deepEqual(seen(main.asked), [["Bearer synthetic-main"], ["m"]]);
        assert.deepEqual(seen(backup.asked), [["Bearer synthetic-backup"], ["vendor/b"]]);
        assert.deepEqual(seen(local.asked), [[undefined], ["free"]], "a server without a key gets no authorization");

        assert.equal((await app.send("DELETE", "/providers/keyed", { provider: "custom-main" })).status, 403);
        assert.equal((await app.send("DELETE", "/providers", { name: "custom-main" })).status, 400);
        assert.equal((await app.send("DELETE", "/providers/keyed", { provider: "custom-main" }, "host")).status, 200);
        assert.match(app.models.resolveModel().modelError ?? "", /No provider endpoint/, "a removed provider stops at once");
      } finally {
        app.close();
      }
    });
  } finally {
    for (const server of [main, backup, local]) server.close();
  }
});

it("reaches a model server of the local network when its own computer declares it, never when a paired device asks", () =>
  installation({}, async (start) => {
    const baseURL = "http://192.0.2.10:8080/v1";
    const app = await start([{ provider: "custom-lan", baseURL, apiKey: "" }]);
    try {
      assert.equal(app.models.createProviderFor("custom-lan/m").baseURL, baseURL);
      for (const bad of ["ftp://192.0.2.10/v1", "http://user:pass@192.0.2.10/v1"]) {
        assert.equal((await app.send("PUT", "/providers/keyed", { provider: "custom-bad", baseURL: bad, apiKey: "" }, "host")).status, 400);
      }
      assert.equal((await app.send("POST", "/providers/models", { baseURL })).status, 400);
    } finally {
      app.close();
    }
  }));

it("lists the provider declared in the environment, keeps its key to itself and removes it without a restart", async () => {
  const server = await fakeProvider(["go-model"]);
  const keyless = await fakeProvider(["m"]);
  try {
    await installation({ PROVIDER: "oc-go", BASE_URL: server.baseURL, API_KEY: "synthetic-env", OPENCODE_GO_API_KEY: "synthetic-env" }, async (start, dir) => {
      await writeFile(join(dir, "providers.json"), JSON.stringify({ other: { api: "openai-completions", baseURL: keyless.baseURL, apiKeyEnv: "OTHER_KEY" } }));
      const app = await start();
      try {
        const env = (await app.listed()).find(({ name }) => name === "oc-go");
        assert.deepEqual([env?.origin, env?.models.map(({ id }) => id)], ["config", ["oc-go/go-model"]]);
        assert.match((await app.send("POST", "/providers/probe", { provider: "oc-go", model: "go-model" })).text, /"ok":true/);
        const asked = server.asked.length;
        assert.match((await app.send("POST", "/providers/probe", { provider: "gone", model: "m" })).text, /"ok":false/);
        assert.equal(server.asked.length, asked, "another provider's model never goes to this address");

        assert.equal((await app.send("DELETE", "/providers/keyed", { provider: "oc-go" }, "host")).status, 200);
        assert.deepEqual(["PROVIDER", "BASE_URL", "API_KEY", "OPENCODE_GO_API_KEY"].map((name) => process.env[name]), [undefined, undefined, undefined, undefined]);
        assert.deepEqual((await app.listed()).map(({ name }) => name), ["other"]);
        assert.match((await app.send("POST", "/providers/probe", { provider: "oc-go", model: "go-model" })).text, /"ok":false/);
        assert.equal(server.asked.length, asked);

        process.env["API_KEY"] = "synthetic-openai";
        assert.match((await app.send("POST", "/providers/probe", { provider: "other", model: "m" })).text, /"ok":true/);
        assert.ok(keyless.asked.every(({ authorization }) => authorization === undefined), "a lone API_KEY is not sent to other addresses");
      } finally {
        app.close();
      }
    });
  } finally {
    server.close();
    keyless.close();
  }
});

it("keeps the models a person adds to a provider beside its published ones, across restarts, until they are removed", async () => {
  const server = await fakeProvider(["published"]);
  const keyed = [{ provider: "custom-hub", baseURL: server.baseURL, apiKey: "synthetic" }];
  try {
    await installation({}, async (start) => {
      let app = await start(keyed);
      const shown = async () => (await app.listed())[0]!.models.map(({ id, custom }) => custom ? `${id} custom` : id);
      const change = async (method: string, body: unknown) => (await app.send(method, "/providers/custom-models", body)).status;
      try {
        assert.deepEqual(await shown(), ["custom-hub/published"]);
        for (const model of [" vendor/new ", "vendor/new", "published"]) assert.equal(await change("POST", { provider: "custom-hub", model }), 200);
        assert.deepEqual(await shown(), ["custom-hub/published", "custom-hub/vendor/new custom"]);
        for (const body of [{ provider: "missing", model: "m" }, { provider: "custom-hub", model: " " }, { provider: "custom-hub", model: "x".repeat(201) }]) {
          assert.equal(await change("POST", body), 400);
        }
        app.close();
        app = await start(keyed);
        assert.deepEqual(await shown(), ["custom-hub/published", "custom-hub/vendor/new custom"]);
        assert.equal(await change("DELETE", { provider: "custom-hub", model: "vendor/new" }), 200);
        assert.equal(await change("DELETE", { provider: "custom-hub", model: "vendor/new" }), 200);
        assert.deepEqual(await shown(), ["custom-hub/published"]);
        await change("POST", { provider: "custom-hub", model: "vendor/new" });
        await app.send("DELETE", "/providers/keyed", { provider: "custom-hub" }, "host");
        await app.send("PUT", "/providers/keyed", keyed[0], "host");
        assert.deepEqual(await shown(), ["custom-hub/published"], "a removed provider takes its added models with it");
      } finally {
        app.close();
      }
    });
  } finally {
    server.close();
  }
});
