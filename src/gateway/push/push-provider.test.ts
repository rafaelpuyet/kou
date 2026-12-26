import { it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { AppBase } from "../../app/app-bootstrap.js";
import { createCatalogHandlers } from "../../app/models/app-catalog.js";
import { createModelsSubsystem } from "../../app/models/app-models.js";
import { defaults } from "../../config/schema.js";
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
