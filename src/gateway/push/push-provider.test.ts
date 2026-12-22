import { it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { withDir } from "../../testing/toolkit.js";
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
