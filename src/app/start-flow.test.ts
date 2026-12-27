// The start flow: the daemon boots with its channel listening, boots without a
// provider, and resolves config, profile and memory.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { PRODUCT_VERSION } from "../version.js";
import { withCatalog, withDir } from "../testing/tmp.js";
import { until, withEnv } from "../testing/toolkit.js";
import { loadConfig } from "../config/index.js";
import { journalDirFor, memoryDirFor, profileDir } from "../memory/loader.js";
import { appendMessages, createSession as createChatSession, listPendingSubagentResults, loadTranscript, recordPendingSubagentResult } from "../session/index.js";
import { subagentResultMessage } from "../subagents/delivery.js";
import { TestChannel } from "../testing/channel.js";
import { PushChannel } from "../gateway/push/channel.js";
import { EventQueue } from "../gateway/push/queue.js";
import type { Gateway } from "../gateway/index.js";
import { composeApp } from "../app.js";
import { acquireInstanceLock } from "./lock.js";
import { createModelsSubsystem } from "./models/app-models.js";
import { defaults } from "../config/schema.js";
import { CHAT_SESSION_ID, NO_MODEL_CONFIGURED } from "./config.js";
import { log } from "../logger.js";


describe("start flow: the daemon boots", () => {
  it("refuses a second daemon on the same data folder and takes over a dead one", () =>
    withDir("kou-lock-", async (dir) => {
      const release = acquireInstanceLock(dir);
      assert.throws(() => acquireInstanceLock(dir), /already running on this data folder/, "one daemon per folder");
      release();
      acquireInstanceLock(dir)();
      const lock = new URL("./lock.ts", import.meta.url).href;
      const other = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
        `(await import(${JSON.stringify(lock)})).acquireInstanceLock(${JSON.stringify(dir)}); console.log("held"); setInterval(() => {}, 1000);`,
      ], { stdio: ["ignore", "pipe", "inherit"] });
      await once(other.stdout, "data");
      assert.throws(() => acquireInstanceLock(dir), /already running on this data folder/, "another process holds it");
      other.kill("SIGKILL");
      await once(other, "exit");
      acquireInstanceLock(dir)();
    }));

  it("starts without a model, keeps history and pending subagent results, and fails the turn clearly", () =>
    withDir("kou-start-boot-", async (dataDir) => {
      const sink = new TestChannel();
      const updateDir = join(dataDir, "update");
      await mkdir(updateDir, { recursive: true });
      const pending = join(updateDir, "pending.json");
      await writeFile(pending, JSON.stringify({
        kind: "app-dir", version: PRODUCT_VERSION, items: [],
        backupDir: join(updateDir, "backup"), stageDir: join(updateDir, "stage"),
      }));
      sink.receive = () => assert.equal(existsSync(pending), false, "boot is committed before accepting messages");
      const queue = new EventQueue(join(dataDir, "push", "queue.json"));
      const phone = new PushChannel({ queue, port: 0, host: "127.0.0.1", printPairing: false });
      let gateway: Gateway | undefined;
      // Boot from a clean working directory: a local kou.config.json in the repo must not leak a model in.
      await withCatalog({}, () =>
        withEnv(
          { DATA_DIR: dataDir, MEMORY_DIR: undefined, PROFILE: undefined, MODEL: "", PROVIDER: "", BASE_URL: "", API_KEY: "", KOU_TELEMETRY_URL: "off" },
          async () => {
            const at = new Date().toISOString();
            const outcome = { id: "from-last-boot", ok: true, goal: "inspect", result: "inspection complete" };
            const result = subagentResultMessage(outcome, at);
            await recordPendingSubagentResult(dataDir, CHAT_SESSION_ID, { id: outcome.id, ok: true, at }, result);
            const dev = createChatSession(dataDir, "Kou Dev");
            const devOutcome = { id: "from-last-boot-dev", ok: true, goal: "inspect dev", result: "dev inspection" };
            await recordPendingSubagentResult(dataDir, dev.id, { id: devOutcome.id, ok: true, at }, subagentResultMessage(devOutcome, at));
            const app = await composeApp({ channels: [sink, phone], onReady: (runtime) => { gateway = runtime.gateway; } });
            try {
              assert.ok(gateway);
              assert.equal(app.getModel(), "", "no model configured");
              assert.ok(gateway.channelNames().includes("push"), "the phone channel is up");
              await until(() =>
                [CHAT_SESSION_ID, dev.id].every((sessionId) =>
                  queue.since(0).some((event) =>
                    event.kind === "turn-status" && event.state === "failed" && event.sessionId === sessionId,
                  ),
                ),
              );
              assert.deepEqual((await listPendingSubagentResults(dataDir, CHAT_SESSION_ID)).map((notice) => notice.id), [outcome.id]);
              assert.deepEqual((await listPendingSubagentResults(dataDir, dev.id)).map((notice) => notice.id), [devOutcome.id]);
              const cursor = queue.cursor();
              await assert.rejects(gateway.incoming({ id: "b1", user: "me", channel: "push", text: "hola" }), /No model configured/);
              const events = queue.since(cursor);
              const statuses = events.filter((event) => event.kind === "turn-status");
              assert.deepEqual(statuses.map((event) => event.state), ["started", "failed"]);
              assert.equal(statuses[0]?.turnId, statuses[1]?.turnId);
              assert.equal(statuses[1]?.state === "failed" && statuses[1].reason, NO_MODEL_CONFIGURED);
              const failure = events.find((event) => event.kind === "error");
              assert.deepEqual(
                failure?.kind === "error" ? [failure.code, failure.actions] : undefined,
                ["model", ["model"]],
                "the failure travels as its card, not as raw text",
              );
              assert.equal(events.some((event) => event.kind === "notice"), false, "no failure bubble");
              assert.ok(events.every((event) => event.kind !== "message"), "there is no invented reply");
              assert.deepEqual((await loadTranscript(dataDir, CHAT_SESSION_ID)).map((message) => message.content), [result.content, "hola"]);
            } finally {
              const closing = app.stop();
              assert.equal(app.stop(), closing);
              await closing;
            }
          },
        ),
      );
    }));

  it("requires a model and a usable provider endpoint", () =>
    withDir("kou-model-start-", async (dataDir) => {
      const models = createModelsSubsystem({ config: defaults, dataDir });
      assert.equal(models.modelRefError("  "), NO_MODEL_CONFIGURED);
      await withEnv({ PROVIDER: "", BASE_URL: "", API_KEY: "" }, async () => {
        assert.equal(models.modelRefError("openai/gpt-4o"), undefined);
        assert.match(models.modelRefError("openai-compatible/model") ?? "", /No provider endpoint/);
      });
      await withEnv({ PROVIDER: "openai-compatible", BASE_URL: "https://example.com/v1", API_KEY: "" }, async () => {
        assert.equal(models.modelRefError("openai-compatible/model"), undefined);
      });
    }));
});

describe("start flow: configuration", () => {
  it("loads and validates the file, drops unknown and invalid keys behind a warning, and migrates legacy model keys", () =>
    withDir("kou-start-cfg-", async (dir) => {
      const file = join(dir, "kou.config.json");
      await writeFile(file, JSON.stringify({
        model: "base/model", dataDir: dir, provider: { name: "openai", baseURL: "", apiKey: "" },
        legacyThing: true, memory: { userCharLimit: 10, memoryCharLimit: 2200 }, compactionThreshold: 5,
      }), "utf-8");
      const warnings: string[] = [];
      const warn = log.warn;
      log.warn = (...args: unknown[]): void => { warnings.push(args.map((a) => String(a)).join(" ")); };
      try {
        await withEnv({ DATA_DIR: undefined, MEMORY_DIR: undefined, MODEL: undefined, PROVIDER: undefined, API_KEY: undefined, BASE_URL: undefined }, async () => {
          const cfg = loadConfig(dir);
          assert.equal(cfg.modelProfiles["default"]?.primary.model, "base/model", "legacy global model becomes the default profile");
          assert.equal(cfg.modelProfiles["default"]?.primary.provider, "openai", "legacy provider becomes the default profile provider");
          assert.equal(cfg.memory.userCharLimit, 10, "a valid value is kept");
          assert.equal(cfg.compactionThreshold, 0.8, "an invalid value falls back to its default");
          assert.equal((cfg as Record<string, unknown>)["legacyThing"], undefined, "a legacy key never reaches the config");
        });
        assert.equal(loadConfig(dir).modelProfiles["default"]?.primary.model, "base/model", "the migrated config stays stable");
      } finally {
        log.warn = warn;
      }
      assert.ok(warnings.some((w) => w.includes("legacyThing")), "the legacy key is named");
      assert.ok(warnings.some((w) => w.includes("compactionThreshold")), "the ignored value is named");

      await writeFile(file, "[1,2,3]", "utf-8");
      assert.throws(() => loadConfig(dir), /not a valid configuration object/);
    }));
});

describe("start flow: memory and sessions", () => {
  it("keeps one identity, journal and session store in fixed locations, with no installation profiles", () =>
    withDir("kou-start-profile-", async (dir) => {
      const shared = join(dir, "shared-memory");
      assert.equal(profileDir(dir), join(resolve(dir), "profiles", "default"));
      assert.equal(journalDirFor(dir), join(resolve(dir), "memory", "journal", "default"));
      assert.equal(memoryDirFor(dir, { memoryDir: shared }), shared);
      assert.equal(journalDirFor(dir, { memoryDir: shared }), join(shared, "journal", "default"));

      await appendMessages(dir, CHAT_SESSION_ID, [{ role: "user", content: "soy kou" }]);
      assert.deepEqual((await loadTranscript(dir, CHAT_SESSION_ID)).map((m) => m.content), ["soy kou"]);
    }));
});
