import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withDir } from "../../testing/toolkit.js";
import { DeviceStore } from "./devices.js";
import { EventQueue } from "./queue.js";
import { PushChannel } from "./channel.js";
import { Policy, policyOptionsFromConfig } from "../../tools/policy.js";
import { ToolRegistry } from "../../tools/registry.js";
import { normalizeModelProfiles, type ModelProfiles } from "../../llm/model-profiles.js";
import { auth, post, providerSettings, rig } from "../push-test-helpers.js";

it("the phone reads the model catalog and rejects the removed global model settings", async () => {
  await withDir("kou-push-config-", async (dir) => {
    let routineProfile = "";
    const channel = new PushChannel({
      port: 0,
      host: "127.0.0.1",
      dataDir: dir,
      devices: new DeviceStore(dir),
      queue: new EventQueue(join(dir, "queue.json")),
      printPairing: false,
      tuning: { read: () => ({ model: "oc-go/deepseek-v4.1-flash", reasoning: "high" }) },
      inventory: () => ({ mcp: [], loading: false }),
      catalog: async () => ({
        providers: [{ name: "openrouter", baseURL: "https://openrouter.ai/api/v1", models: [{ id: "anthropic/claude-sonnet-4.5", images: true }] }],
        levels: ["low", "medium", "high"],
      }),
      routines: async () => [
        { name: "daily report", schedule: "every day at 20:00", next: "2026-10-31T23:00:00.000Z", paused: false, system: false, prompt: "How is the day going?", modelProfile: routineProfile },
      ],
      setRoutineProfile: async (id, profile) => {
        if (id !== "daily") return false;
        routineProfile = profile;
        return true;
      },
      modelProfiles: {
        configPath: join(dir, "kou.config.json"),
        list: () => normalizeModelProfiles({ fast: { name: "Fast", primary: { provider: "openai", model: "gpt-4o-mini" } } }),
        replace: () => undefined,
      },
      settings: providerSettings(dir),
    });
    await channel.listen();
    const code = channel.store.newPairCode();
    const base = `http://127.0.0.1:${channel.port}`;
    const paired = (await (
      await fetch(`${base}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, name: "Pixel 8" }),
      })
    ).json()) as { token: string };
    const r = { channel, base, token: paired.token, close: () => channel.stop() };
    try {
      const settings = (await (await fetch(`${base}/settings`, { headers: auth(paired.token) })).json()) as Record<string, unknown>;
      assert.equal("model" in settings || "provider" in settings || "fallback" in settings, false, "global model settings are gone");
      const engine = { name: "custom", command: "speak", format: "wav", args: ["{output}"] };
      for (const invalid of [{ ...engine, ignored: true }, { ...engine, args: ["{output}", 4] }]) {
        const rejected = await post(base, "/settings", { voice: { engine: invalid } }, paired.token);
        assert.equal(rejected.status, 400);
      }
      for (const patch of [{ model: "openai/gpt-4o-mini" }, { provider: { name: "x" } }, { fallback: "backup/model" }, { apiKey: "x" }]) {
        const refused = await fetch(`${base}/settings`, {
          method: "POST",
          headers: { ...auth(paired.token), "content-type": "application/json" },
          body: JSON.stringify(patch),
        });
        assert.equal(refused.status, 400, "legacy settings are not accepted silently");
      }
      const tuned = (await (await fetch(`${base}/settings`, {
        method: "POST",
        headers: { ...auth(paired.token), "content-type": "application/json" },
        body: JSON.stringify({ compactionThreshold: 0.7 }),
      })).json()) as { compactionThreshold: number };
      assert.equal(tuned.compactionThreshold, 0.7, "live settings still apply");
      assert.equal((await fetch(`${base}/settings`)).status, 401, "nobody unpaired reads it");
      assert.equal((await fetch(`${base}/inventory`)).status, 401);
      const inventory = await fetch(`${base}/inventory`, { headers: auth(paired.token) });
      assert.deepEqual(await inventory.json(), { plugins: [], mcp: [], loading: false });
      const models = (await (await fetch(`${base}/models`, { headers: auth(paired.token) })).json()) as {
        providers: Array<{ name: string; models: Array<{ id: string; images?: boolean }> }>;
        current: { model: string; reasoning: string };
      };
      assert.deepEqual(models.providers[0]?.models.map((m) => [m.id, m.images]), [["anthropic/claude-sonnet-4.5", true]]);
      assert.deepEqual(models.current, { model: "oc-go/deepseek-v4.1-flash", reasoning: "high" });
      assert.equal((await fetch(`${base}/models`)).status, 401, "and nobody else sees the catalog");
      const routines = (await (await fetch(`${base}/routines`, { headers: auth(paired.token) })).json()) as {
        routines: Array<{ name: string; schedule: string; paused: boolean; prompt?: string }>;
      };
      assert.deepEqual(routines.routines.map((r) => [r.name, r.schedule, r.paused, r.prompt]), [
        ["daily report", "every day at 20:00", false, "How is the day going?"],
      ]);
      assert.equal((await fetch(`${base}/routines`)).status, 401, "and nobody else sees them");
      const choose = (id: string, profile: string) => post(base, "/routines/profile", { id, profile }, paired.token);
      const chosen = async (response: Response) => ((await response.json()) as { routines: Array<{ modelProfile?: string }> }).routines[0]?.modelProfile;
      assert.equal(await chosen(await choose("daily", "Fast")), "fast", "a routine takes a profile by id or name");
      assert.equal((await choose("daily", "nope")).status, 400);
      assert.equal((await choose("missing", "fast")).status, 404);
      assert.equal(await chosen(await choose("daily", "")), "", "and goes back to its session's");
    } finally {
      r.close();
    }
  });
});
it("edits per-action permissions live, persists them and leaves other config keys intact", async () => {
  await withDir("kou-push-permissions-", async (dir) => {
    const configPath = join(dir, "kou.config.json");
    const initial = {
      $comment: "keep me",
      model: "openai/gpt-4o-mini",
      permissions: {
        $comment: "permissions note",
        tools: { read: "ask" },
        exec: { ask: ["git push*"] },
      },
    };
    writeFileSync(configPath, JSON.stringify(initial, null, 2), "utf-8");
    const policy = new Policy(policyOptionsFromConfig({ permissions: initial.permissions }, dir));
    const registry = new ToolRegistry();
    registry.register("read", {} as never);
    registry.register("memory", {} as never);
    const r = await rig(dir, { permissions: { policy, registry, configPath } });
    try {
      assert.equal((await fetch(`${r.base}/permissions`)).status, 401, "requires device auth");
      const before = (await (await fetch(`${r.base}/permissions`, { headers: auth(r.token) })).json()) as {
        tools: Array<{ name: string; actions: string[]; default: string; rules: Record<string, string> }>;
        exec: { ask: string[]; deny: string[] };
      };
      assert.deepEqual(before.tools.map((t) => t.name), ["memory", "read"]);
      assert.deepEqual([before.tools[0]?.actions.includes("write"), before.tools[0]?.default, before.tools[1]?.default], [true, "auto", "ask"]);
      assert.deepEqual(before.exec, { ask: ["git push*"], deny: [] });
      assert.equal(policy.check("read", {}).mode, "ask");

      const changed = await post(r.base, "/permissions", {
        tools: { memory: { write: "deny", search: "ask" }, read: null },
        exec: { deny: ["rm *"] },
      }, r.token);
      assert.equal(changed.status, 200);
      const snapshot = (await changed.json()) as typeof before;
      assert.deepEqual(snapshot.tools.find((t) => t.name === "memory"), {
        name: "memory",
        actions: ["search", "list", "read", "write", "move", "delete"],
        default: "auto",
        rules: { write: "deny", search: "ask" },
      });
      assert.equal(snapshot.tools.find((t) => t.name === "read")?.default, "auto");
      assert.deepEqual(snapshot.exec, { ask: ["git push*"], deny: ["rm *"] });
      assert.equal(policy.check("memory", { action: "write" }).decision, "deny", "next check uses the new rule");
      assert.equal(policy.check("memory", { action: "search" }).mode, "ask");
      assert.equal(policy.check("read", {}).mode, "auto");
      const persisted = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, any>;
      assert.equal(persisted["$comment"], "keep me");
      assert.equal(persisted["model"], "openai/gpt-4o-mini");
      assert.equal(persisted["permissions"]["$comment"], "permissions note");
      assert.deepEqual(persisted["permissions"]["tools"], { memory: { search: "ask", write: "deny" } });
      assert.deepEqual(persisted["permissions"]["exec"], { ask: ["git push*"], deny: ["rm *"] });

      assert.equal((await post(r.base, "/permissions", { tools: { memory: "allow" } }, r.token)).status, 400);
      assert.equal((await post(r.base, "/permissions", { exec: { ask: "nope" } }, r.token)).status, 400);
      assert.equal(policy.check("memory", { action: "write" }).decision, "deny", "a rejected patch changes nothing");
    } finally {
      r.close();
    }
  });
});
it("lists and replaces model profiles live, protecting the default and profiles in use", async () => {
  await withDir("kou-push-profiles-", async (dir) => {
    const configPath = join(dir, "kou.config.json");
    writeFileSync(configPath, JSON.stringify({
      $comment: "keep me",
      modelProfiles: {
        default: { name: "Base", primary: { provider: "openai", model: "gpt-4o-mini" }, fallback: null },
        old: { name: "Old", primary: { provider: "openai", model: "old/model" }, fallback: null },
        used: { name: "Used", primary: { provider: "openai", model: "used/model" }, fallback: null },
      },
    }), "utf-8");
    let live: ModelProfiles = normalizeModelProfiles({
      default: { name: "Base", primary: { provider: "openai", model: "gpt-4o-mini" }, fallback: null },
      old: { name: "Old", primary: { provider: "openai", model: "old/model" }, fallback: null },
      used: { name: "Used", primary: { provider: "openai", model: "used/model" }, fallback: null },
    });
    const r = await rig(dir, {
      modelProfiles: {
        configPath,
        list: () => live,
        replace: (next) => { live = next; },
        inUse: (id) => id === "used",
      },
    });
    try {
      assert.equal((await fetch(`${r.base}/model-profiles`)).status, 401);
      const before = (await (await fetch(`${r.base}/model-profiles`, { headers: auth(r.token) })).json()) as {
        profiles: Array<{ id: string; name: string }>;
      };
      assert.deepEqual(before.profiles.map((p) => [p.id, p.name]), [["default", "Base"], ["old", "Old"], ["used", "Used"]]);
      const saved = await post(r.base, "/model-profiles", {
        profiles: [
          { id: "default", name: "Base", primary: { provider: "openai", model: "gpt-5", reasoning: "high", contextWindow: 64000 }, fallback: { provider: "oc-go", model: "deepseek" } },
          { id: "used", name: "Used", primary: { provider: "openai", model: "used/model" } },
          { id: "flash", name: "flash", primary: { provider: "openai", model: "gpt-5-mini" } },
        ],
      }, r.token);
      assert.equal(saved.status, 200);
      const snapshot = (await saved.json()) as { profiles: Array<{ id: string; name: string; primary: { provider: string; model: string }; fallback: { provider: string; model: string } | null }> };
      assert.deepEqual(snapshot.profiles.map((p) => [p.id, p.name, p.primary.model, p.fallback?.provider ?? null]), [
        ["default", "Base", "gpt-5", "oc-go"],
        ["flash", "flash", "gpt-5-mini", null],
        ["used", "Used", "used/model", null],
      ]);
      assert.equal(live["default"]?.primary.contextWindow, 64000);
      assert.equal(live["old"], undefined, "removed profiles disappear");
      assert.equal(live["flash"]?.primary.provider, "openai");
      const persisted = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, any>;
      assert.equal(persisted["$comment"], "keep me");
      assert.equal(persisted["modelProfiles"]["default"]["name"], "Base");
      assert.equal(persisted["modelProfiles"]["flash"]["primary"]["provider"], "openai");
      assert.equal(persisted["modelProfiles"]["old"], undefined);
      const defaultRefused = await post(r.base, "/model-profiles", {
        profiles: [{ name: "flash", primary: { provider: "openai", model: "gpt-5-mini" } }],
      }, r.token);
      assert.equal(defaultRefused.status, 400);
      const inUse = await post(r.base, "/model-profiles", {
        profiles: [
          { id: "default", name: "Base", primary: { provider: "openai", model: "gpt-5" } },
          { id: "flash", name: "flash", primary: { provider: "openai", model: "gpt-5-mini" } },
        ],
      }, r.token);
      assert.equal(inUse.status, 400);
      assert.match(((await inUse.json()) as { error: string }).error, /in use by a session or routine/);
      const removedInUse = await post(r.base, "/model-profiles", {
        profiles: [
          { id: "default", name: "Base", primary: { provider: "openai", model: "gpt-5" } },
          { id: "old", name: "Old", primary: { provider: "openai", model: "old/model" } },
          { id: "flash", name: "flash", primary: { provider: "openai", model: "gpt-5-mini" } },
        ],
      }, r.token);
      assert.equal(removedInUse.status, 400, "a profile used by a session or routine cannot be removed");
      for (const bad of [
        { profiles: [{ id: "default", name: "Base", primary: { provider: "openai", model: "m" } }, { name: "a", primary: { provider: "openai", model: "m" } }, { name: "A", primary: { provider: "openai", model: "n" } }] },
        { profiles: [{ id: "default", name: "Base", primary: { provider: "openai", model: "" } }] },
        { profiles: [{ id: "default", name: "Base", primary: { provider: "", model: "m" } }] },
        { profiles: [{ id: "default", name: "Base", primary: { provider: "openai", model: "m" }, fallback: { provider: "openai", model: "m" } }] },
        { profiles: "nope" },
      ]) {
        assert.equal((await post(r.base, "/model-profiles", bad, r.token)).status, 400);
      }
      assert.deepEqual(Object.keys(live).sort(), ["default", "flash", "used"], "invalid requests do not change the live profiles");
    } finally {
      r.close();
    }
  });
});
it("reads and updates the global decision model live, preserving other config keys", async () => {
  await withDir("kou-push-decision-", async (dir) => {
    const configPath = join(dir, "kou.config.json");
    writeFileSync(configPath, JSON.stringify({
      $comment: "keep me",
      modelProfiles: { default: { name: "Base" } },
      decisionModel: { provider: "old", model: "old-model" },
    }), "utf-8");
    let live = { provider: "old", model: "old-model" };
    const r = await rig(dir, {
      decisionModel: {
        configPath,
        read: () => live,
        replace: (next) => { live = next; },
      },
    });
    try {
      assert.equal((await fetch(`${r.base}/decision-model`)).status, 401);
      const before = await (await fetch(`${r.base}/decision-model`, { headers: auth(r.token) })).json();
      assert.deepEqual(before, { provider: "old", model: "old-model" });

      const saved = await post(r.base, "/decision-model", { provider: " opencode-zen ", model: " jev-1.13-free " }, r.token);
      assert.equal(saved.status, 200);
      assert.deepEqual(await saved.json(), { provider: "opencode-zen", model: "jev-1.13-free" });
      assert.deepEqual(live, { provider: "opencode-zen", model: "jev-1.13-free" });
      let persisted = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, any>;
      assert.equal(persisted["$comment"], "keep me");
      assert.deepEqual(persisted["modelProfiles"], { default: { name: "Base" } });
      assert.deepEqual(persisted["decisionModel"], { provider: "opencode-zen", model: "jev-1.13-free" });

      const cleared = await post(r.base, "/decision-model", { provider: "", model: "" }, r.token);
      assert.equal(cleared.status, 200);
      assert.deepEqual(await cleared.json(), { provider: "", model: "" });
      assert.deepEqual(live, { provider: "", model: "" });

      for (const bad of [
        { provider: "openai" },
        { provider: "", model: "m" },
        { provider: "openai", model: "m", extra: true },
        { provider: 5, model: "m" },
        [],
        "nope",
      ]) {
        assert.equal((await post(r.base, "/decision-model", bad, r.token)).status, 400);
      }
      persisted = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, any>;
      assert.deepEqual(persisted["decisionModel"], { provider: "", model: "" }, "rejected patches change neither file nor live model");
      assert.deepEqual(live, { provider: "", model: "" });
    } finally {
      r.close();
    }
  });
});
