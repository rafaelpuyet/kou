// The configuration the process boots with: what keys default to, how a bad key falls
// back without killing boot, the model profile migration and what permission rules mean.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, resolveTimezone } from "./index.js";
import { Policy, policyOptionsFromConfig } from "../tools/policy.js";
import { log } from "../logger.js";
import { withEnv } from "../testing/toolkit.js";
import { withDir } from "../testing/tmp.js";

function captureWarnings<T>(fn: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const original = log.warn;
  log.warn = (...args: unknown[]) => { warnings.push(args.map((a) => String(a)).join(" ")); };
  try { return { result: fn(), warnings }; }
  finally { log.warn = original; }
}

async function writeConfig(dir: string, config: unknown): Promise<void> {
  await writeFile(join(dir, "kou.config.json"), JSON.stringify(config), "utf-8");
}

describe("configuration, defaults and timezone", () => {
  it("resolves the timezone in precedence order", () => {
    assert.equal(resolveTimezone("America/Santiago", { KOU_TZ: "America/Bogota", TZ: "UTC" } as NodeJS.ProcessEnv), "America/Bogota");
    assert.equal(resolveTimezone("", { TZ: "Europe/Madrid" } as NodeJS.ProcessEnv), "Europe/Madrid");
    assert.equal(resolveTimezone("America/Santiago", {} as NodeJS.ProcessEnv), "America/Santiago");
  });
  it("defaults the memory folder, compaction threshold and model profiles, and reads configured ones", () =>
    withDir("kou-cfg-", async (dir) => {
      await withEnv({ MEMORY_DIR: undefined }, async () => {
        const base = loadConfig(dir);
        assert.deepEqual([base.memoryDir, base.compactionThreshold, base.modelProfiles], ["memory", 0.8, {}]);
      });
      await writeConfig(dir, {
        compactionThreshold: 0.5,
        subagents: { ttlHours: 4 },
        modelProfiles: {
          default: { name: "Base", primary: { provider: "openai", model: "gpt-5", reasoning: "high", contextWindow: 64000 }, fallback: null },
          deep: { name: "Deep", primary: { provider: "openai", model: "gpt-5-pro" }, fallback: { provider: "oc-go", model: "deepseek" } },
        },
      });
      const configured = loadConfig(dir);
      assert.deepEqual([configured.compactionThreshold, configured.subagents.ttlHours], [0.5, 4]);
      assert.equal(configured.modelProfiles["default"]?.name, "Base");
      assert.equal(configured.modelProfiles["default"]?.primary.provider, "openai");
      assert.equal(configured.modelProfiles["deep"]?.fallback?.provider, "oc-go");
    }));
  it("migrates the old global model, provider and runtime choices into the default profile with a backup", () =>
    withDir("kou-cfg-migrate-", async (dir) => {
      await writeFile(join(dir, "kou.config.json"), JSON.stringify({
        model: "oc-go/deepseek-v4.1-flash",
        provider: { name: "oc-go", baseURL: "https://x.test/v1", apiKey: "sk-secret" },
        profile: "default",
        profiles: { default: { model: "ignored/model" } },
        dataDir: "./data",
        modelProfiles: { deep: { model: "openai/gpt-5", fallback: "openai/gpt-5-mini" } },
        compactionThreshold: 0.7,
      }), "utf-8");
      await mkdir(join(dir, "data"), { recursive: true });
      await writeFile(join(dir, "data", "model.json"), JSON.stringify({ model: "oc-go/deepseek-v4.1-flash", reasoning: "high" }));
      await writeFile(join(dir, "data", "fallback.json"), JSON.stringify({ model: "openai/gpt-5-mini", reasoning: "low" }));
      const cfg = await withEnv({ MODEL: undefined, PROVIDER: undefined, BASE_URL: undefined, API_KEY: undefined, FALLBACK_MODEL: undefined }, async () => loadConfig(dir));
      assert.equal(cfg.modelProfiles["default"]?.name, "Default");
      assert.deepEqual(cfg.modelProfiles["default"]?.primary, {
        provider: "oc-go", model: "deepseek-v4.1-flash", reasoning: "high", contextWindow: null,
      });
      assert.deepEqual(cfg.modelProfiles["default"]?.fallback, {
        provider: "openai", model: "gpt-5-mini", reasoning: "low", contextWindow: null,
      });
      assert.deepEqual(cfg.modelProfiles["deep"]?.primary, {
        provider: "openai", model: "gpt-5", reasoning: "provider-default", contextWindow: null,
      });
      assert.equal(cfg.modelProfiles["deep"]?.fallback?.provider, "openai");
      const stored = JSON.parse(await readFile(join(dir, "kou.config.json"), "utf-8")) as Record<string, unknown>;
      assert.equal("model" in stored, false, "legacy global keys are removed");
      assert.equal("provider" in stored, false);
      assert.equal("profile" in stored, false);
      assert.equal("profiles" in stored, false);
      assert.equal(JSON.stringify(stored).includes("sk-secret"), false, "the API key is not copied into the config");
      assert.equal(existsSync(join(dir, "kou.config.json.bak")), true, "a backup is left before rewriting");
      assert.equal(JSON.parse(readFileSync(join(dir, "kou.config.json.bak"), "utf-8"))["model"], "oc-go/deepseek-v4.1-flash");
      const second = loadConfig(dir);
      assert.deepEqual(JSON.parse(await readFile(join(dir, "kou.config.json"), "utf-8")).modelProfiles, stored["modelProfiles"]);
      assert.equal(second.modelProfiles["default"]?.primary.model, "deepseek-v4.1-flash", "the migration is idempotent");
    }));
});

describe("a tolerant read", () => {
  it("falls back per key for an invalid value, keeps the valid keys and warns with the ignored value", () =>
    withDir("kou-cfg-", async (dir) => {
      await writeConfig(dir, {
        compactionThreshold: "not-a-number",
        memory: { userCharLimit: 5000, memoryCharLimit: "bad" },
        vision: { model: "vision/model" },
        subagents: { ttlHours: 4, bogus: -1 },
      });
      const { result: cfg, warnings } = captureWarnings(() => loadConfig(dir));
      assert.deepEqual([cfg.compactionThreshold, cfg.memory.userCharLimit, cfg.memory.memoryCharLimit], [0.8, 5000, 2200]);
      assert.equal((cfg as Record<string, unknown>)["vision"], undefined, "the legacy key never reaches the config");
      assert.equal(cfg.subagents.ttlHours, 4, "invalid sibling key does not poison the valid one");
      assert.ok(warnings.some((w) => w.includes("compactionThreshold") && w.includes("not-a-number")));
      assert.ok(warnings.some((w) => w.includes("memory.memoryCharLimit")));
      assert.ok(warnings.some((w) => w.includes("vision")), "the unknown key is reported");
    }));
  it("aborts on a config that is not an object or not JSON, and treats a directory as absent", () =>
    withDir("kou-cfg-", async (dir) => {
      await writeConfig(dir, [1, 2, 3]);
      assert.throws(() => loadConfig(dir), /valid configuration object/);
      await writeFile(join(dir, "kou.config.json"), "{ not json", "utf-8");
      assert.throws(() => loadConfig(dir), /not valid JSON/);
      await rm(join(dir, "kou.config.json"));
      await mkdir(join(dir, "kou.config.json"));
      const { result: cfg, warnings } = captureWarnings(() => loadConfig(dir));
      assert.equal(cfg.memoryDir, "memory", "boot proceeds with defaults instead of EISDIR");
      assert.ok(warnings.some((w) => w.includes("is a directory")), "the operator is told the mount point is not a file");
    }));
});

describe("permission rules", () => {
  async function policyFromConfig(dir: string, permissions: Record<string, unknown>): Promise<Policy> {
    await writeConfig(dir, { permissions });
    const cfg = loadConfig(dir);
    return new Policy(policyOptionsFromConfig({ permissions: cfg.permissions }, dir));
  }
  it("defaults to permissive and keeps tools and exec rules through the parse", () =>
    withDir("kou-cfg-", async (dir) => {
      assert.deepEqual(loadConfig(dir).permissions, {});
      await writeConfig(dir, { permissions: { tools: { bash: "deny" }, exec: { deny: ["git push*"] } } });
      const configured = loadConfig(dir);
      assert.deepEqual(configured.permissions.tools, { bash: "deny" });
      assert.deepEqual(configured.permissions.exec?.deny, ["git push*"]);
    }));
  it("honors configured deny and ask rules and allows everything else", () =>
    withDir("kou-cfg-", async (dir) => {
      const open = await policyFromConfig(dir, {});
      assert.equal(open.check("bash", { command: "git push origin main" }).mode, "auto");
      const ruled = await policyFromConfig(dir, { tools: { write: "deny", edit: "ask" }, exec: { deny: ["git push*"], ask: ["curl*"] } });
      const denied = ruled.check("bash", { command: "git push origin main" });
      assert.equal(denied.decision, "deny");
      assert.match(denied.reason, /command matches deny rule "git push\*"/);
      assert.deepEqual([
        ruled.check("bash", { command: "git fetch origin" }).mode,
        ruled.check("bash", { command: "curl https://example.com" }).mode,
        ruled.check("write", { path: "a.txt" }).decision,
        ruled.check("edit", { path: "a.txt" }).mode,
        ruled.check("read", { path: "a.txt" }).mode,
      ], ["auto", "ask", "deny", "ask", "auto"]);
      const toolAsk = await policyFromConfig(dir, { tools: { bash: "ask" } });
      assert.equal(toolAsk.check("bash", { command: "git status" }).mode, "ask");
    }));
  it("resolves per-action rules with specific action over * over the legacy string", () =>
    withDir("kou-cfg-", async (dir) => {
      const open = await policyFromConfig(dir, {
        tools: {
          memory: { read: "deny", write: "ask", "*": "ask", search: "auto" },
          read: { "*": "deny" },
          edit: "ask",
          vault: { list: "deny", fill: "ask" },
          bash: { "*": "ask" },
          mcp: { "*": "ask" },
        },
        exec: { deny: ["rm *"], ask: ["curl*"] },
      });
      assert.deepEqual([
        open.check("memory", { action: "read" }).decision,
        open.check("memory", { action: "write" }).mode,
        open.check("memory", { action: "list" }).mode,
        open.check("memory", { action: "search" }).mode,
        open.check("read", {}).decision,
        open.check("edit", {}).mode,
      ], ["deny", "ask", "ask", "auto", "deny", "ask"]);
      assert.deepEqual([
        open.check("vault", { action: "list" }).decision,
        open.check("vault", { action: "fill", type: "login" }).mode,
      ], ["deny", "ask"]);
      assert.equal(new Policy({ dataDir: dir }).check("vault", { action: "fill" }).mode, "ask", "fill always asks");
      assert.equal(new Policy({ dataDir: dir, toolRules: { vault: { fill: "deny" } } }).check("vault", { action: "fill" }).decision, "deny");
      const shellDeny = open.check("bash", { command: "rm -rf build" });
      assert.equal(shellDeny.decision, "deny");
      assert.match(shellDeny.reason, /command matches deny rule "rm \*"/);
      assert.equal(open.check("bash", { command: "git status" }).mode, "ask");
      assert.equal(open.check("bash", { command: "curl https://example.com" }).mode, "ask");
      const mcpAsk = open.check("mcp", { server: "s", tool: "t", readOnly: true });
      assert.equal(mcpAsk.mode, "ask");
      assert.equal(new Policy({ dataDir: dir, toolRules: { mcp: { "*": "deny" } } }).check("mcp", { server: "s", tool: "t" }).decision, "deny");
      open.updateRules({ toolRules: { read: "deny" }, execAsk: [], execDeny: [] });
      assert.equal(open.check("read", {}).decision, "deny", "hot update replaces the parsed rules");
      assert.equal(open.check("bash", { command: "rm -rf build" }).mode, "auto", "old exec patterns are gone");
    }));
  it("migrates legacy view permissions to widget and no longer honors the legacy tool name", () =>
    withDir("kou-cfg-", async (dir) => {
      await writeConfig(dir, { permissions: { tools: { view: { show: "deny", rules: "ask", "*": "auto" } } } });
      const migrated = loadConfig(dir);
      assert.deepEqual(migrated.permissions.tools, { widget: { show: "deny", rules: "ask", "*": "auto" } });
      assert.equal(existsSync(join(dir, "kou.config.json.bak")), true, "a backup is left before rewriting");
      const stored = JSON.parse(await readFile(join(dir, "kou.config.json"), "utf-8")) as { permissions?: { tools?: Record<string, unknown> } };
      assert.equal(Object.hasOwn(stored.permissions?.tools ?? {}, "view"), false);
      const policy = new Policy(policyOptionsFromConfig(migrated, dir));
      assert.deepEqual([
        policy.check("widget", { action: "show" }).decision,
        policy.check("widget", { action: "rules" }).mode,
        policy.check("widget", { action: "other" }).mode,
      ], ["deny", "ask", "auto"]);
      assert.equal(new Policy({ dataDir: dir, toolRules: { view: "deny" } }).check("widget", { action: "show" }).mode, "auto");

      await writeConfig(dir, { permissions: { tools: { view: { show: "deny" }, widget: { rules: "ask" } } } });
      const merged = loadConfig(dir);
      assert.deepEqual(merged.permissions.tools, { widget: { show: "deny", rules: "ask" } });
      const current = await policyFromConfig(dir, { tools: { widget: { show: "ask", "*": "deny" } } });
      assert.deepEqual([
        current.check("widget", { action: "show" }).mode,
        current.check("widget", { action: "rules" }).decision,
      ], ["ask", "deny"]);
    }));
});
