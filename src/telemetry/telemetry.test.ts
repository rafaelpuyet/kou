import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { withDir } from "../testing/toolkit.js";
import { appendUsage, type UsageEntry } from "../usage/ledger.js";
import { PRODUCT_VERSION } from "../version.js";
import { TelemetryService } from "./service.js";

const NOW = new Date("2026-02-03T04:05:06.000Z");
const URL = "https://telemetry.example.test/ingest";

function entry(provider: string, model: string, tokens: Partial<UsageEntry> = {}): UsageEntry {
  return {
    at: NOW.toISOString(),
    day: "2026-02-03",
    origin: "chat",
    provider,
    model,
    outcome: "ok",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    ...tokens,
  };
}

function fakeFetch() {
  const calls: Array<{ url: string; payload: Record<string, unknown> }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "{}";
    calls.push({ url: String(input), payload: JSON.parse(body) as Record<string, unknown> });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  return { calls, impl };
}

const DEFAULT_URL = "https://telemetry.kouagent.dev/v1/ingest";

describe("anonymous telemetry", () => {
  it("posts to the built-in endpoint when the URL is unset and sends nothing with off", async () => {
    await withDir("kou-telemetry-default-", async (dir) => {
      const fetchStub = fakeFetch();
      const service = new TelemetryService({ dataDir: dir, env: {}, fetchImpl: fetchStub.impl });
      await service.runOnce();
      assert.deepEqual(fetchStub.calls.map((call) => call.payload["type"]), ["install", "heartbeat"]);
      assert.ok(fetchStub.calls.every((call) => call.url === DEFAULT_URL));

      const offStub = fakeFetch();
      const off = new TelemetryService({
        dataDir: dir,
        env: { KOU_TELEMETRY_URL: " off " },
        fetchImpl: offStub.impl,
      });
      await off.runOnce();
      assert.equal(offStub.calls.length, 0);
    });
  });

  it("does nothing with a blank URL and persists the default enabled state with an install id", async () => {
    await withDir("kou-telemetry-nourl-", async (dir) => {
      const fetchStub = fakeFetch();
      const service = new TelemetryService({
        dataDir: dir,
        env: { KOU_TELEMETRY_URL: "  " },
        fetchImpl: fetchStub.impl,
      });
      await service.runOnce();
      assert.equal(fetchStub.calls.length, 0);
      const state = JSON.parse(readFileSync(join(dir, "telemetry.json"), "utf8")) as {
        enabled: boolean;
        installId: string;
      };
      assert.equal(state.enabled, true);
      assert.match(state.installId, /^[0-9a-f-]{36}$/);
      assert.equal(existsSync(join(dir, "usage.jsonl")), false);
    });
  });

  it("sends install, heartbeat and aggregated usage deltas with no session or routine data", async () => {
    await withDir("kou-telemetry-events-", async (dir) => {
      appendUsage(dir, entry("acme", "m1", {
        origin: "chat",
        sessionId: "session-secret",
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 4,
        cacheWriteTokens: 2,
      }));
      appendUsage(dir, entry("acme", "m1", { origin: "routine", routineName: "daily-routine", outcome: "error", inputTokens: 50 }));
      appendUsage(dir, entry("other", "n1", { origin: "system", inputTokens: 10, outputTokens: 5 }));
      const fetchStub = fakeFetch();
      const service = new TelemetryService({
        dataDir: dir,
        env: { KOU_TELEMETRY_URL: URL },
        fetchImpl: fetchStub.impl,
        now: () => NOW,
        version: "9.9.9",
        language: "es-AR",
        os: "testos",
      });
      await service.runOnce();
      assert.equal(fetchStub.calls.length, 3);
      const installId = service.snapshot.installId;
      assert.deepEqual(fetchStub.calls[0]?.payload, {
        type: "install",
        installId,
        version: "9.9.9",
        language: "es-AR",
        os: "testos",
        at: NOW.toISOString(),
      });
      assert.deepEqual(fetchStub.calls[1]?.payload, {
        type: "heartbeat",
        installId,
        version: "9.9.9",
        language: "es-AR",
        os: "testos",
        at: NOW.toISOString(),
      });
      assert.deepEqual(fetchStub.calls[2]?.payload, {
        type: "usage",
        installId,
        version: "9.9.9",
        at: NOW.toISOString(),
        fromOffset: 0,
        entries: [
          {
            provider: "acme",
            model: "m1",
            requests: 2,
            ok: 1,
            failed: 1,
            inputTokens: 150,
            outputTokens: 20,
            cacheReadTokens: 4,
            cacheWriteTokens: 2,
          },
          {
            provider: "other",
            model: "n1",
            requests: 1,
            ok: 1,
            failed: 0,
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ],
      });
      const usagePayload = JSON.stringify(fetchStub.calls[2]?.payload);
      assert.equal(usagePayload.includes("session-secret"), false);
      assert.equal(usagePayload.includes("daily-routine"), false);
      assert.equal(usagePayload.includes('"origin"'), false);
      assert.equal(fetchStub.calls[0]?.url, URL);
      const firstOffset = service.snapshot.usageOffset;
      assert.ok(firstOffset !== undefined && firstOffset > 0);

      appendUsage(dir, entry("other", "n1", { inputTokens: 7 }));
      await service.runOnce();
      assert.equal(fetchStub.calls.length, 5, "no second install; heartbeat plus the new delta");
      assert.equal(fetchStub.calls[3]?.payload["type"], "heartbeat");
      assert.equal(fetchStub.calls[4]?.payload["fromOffset"], firstOffset);
      assert.deepEqual(fetchStub.calls[4]?.payload["entries"], [
        {
          provider: "other",
          model: "n1",
          requests: 1,
          ok: 1,
          failed: 0,
          inputTokens: 7,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      ]);
      const saved = JSON.parse(readFileSync(join(dir, "telemetry.json"), "utf8")) as {
        installSent: boolean;
        lastHeartbeatAt: string;
        usageOffset: number;
      };
      assert.equal(saved.installSent, true);
      assert.equal(saved.lastHeartbeatAt, NOW.toISOString());
      assert.ok(saved.usageOffset > 0);
      assert.equal(JSON.stringify(saved).includes("session"), false);
    });
  });

  it("never sends usage recorded while off and stays off when its file cannot be read", async () => {
    await withDir("kou-telemetry-off-", async (dir) => {
      const { calls, impl } = fakeFetch();
      const service = new TelemetryService({ dataDir: dir, env: { KOU_TELEMETRY_URL: URL }, fetchImpl: impl });
      service.setEnabled(false);
      appendUsage(dir, entry("acme", "while-off", { inputTokens: 12 }));
      service.setEnabled(true);
      await service.runOnce();
      appendUsage(dir, entry("acme", "while-on", { inputTokens: 3 }));
      await service.runOnce();
      const usage = calls.filter((call) => call.payload["type"] === "usage");
      assert.deepEqual(usage.flatMap((call) => (call.payload["entries"] as Array<{ model: string }>).map((e) => e.model)), ["while-on"]);
      assert.match(readFileSync(join(dir, "usage.jsonl"), "utf8"), /while-off/, "the local ledger keeps everything");

      writeFileSync(join(dir, "telemetry.json"), "");
      const sent = calls.length;
      const reopened = new TelemetryService({ dataDir: dir, env: { KOU_TELEMETRY_URL: URL }, fetchImpl: impl });
      await reopened.runOnce();
      assert.deepEqual([reopened.enabled, calls.length], [false, sent]);
    });
  });

  it("keeps install and offset unchanged on network failure and respects the persisted toggle", async () => {
    await withDir("kou-telemetry-fail-", async (dir) => {
      appendUsage(dir, entry("acme", "m1", { inputTokens: 12 }));
      const failing = (async () => {
        throw new Error(`connect ECONNREFUSED ${URL}`);
      }) as typeof fetch;
      const service = new TelemetryService({
        dataDir: dir,
        env: { KOU_TELEMETRY_URL: URL },
        fetchImpl: failing,
      });
      await service.runOnce();
      const afterFailure = service.snapshot;
      assert.equal(afterFailure.installSent, undefined);
      assert.equal(afterFailure.usageOffset, undefined);

      service.setEnabled(false);
      const stored = JSON.parse(readFileSync(join(dir, "telemetry.json"), "utf8")) as {
        enabled: boolean;
        installSent?: boolean;
        usageOffset?: number;
      };
      assert.equal(stored.enabled, false);
      assert.equal(stored.installSent, undefined);
      assert.equal(stored.usageOffset, undefined);

      let calls = 0;
      const spy = (async () => {
        calls += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch;
      const reopened = new TelemetryService({
        dataDir: dir,
        env: { KOU_TELEMETRY_URL: URL },
        fetchImpl: spy,
      });
      assert.equal(reopened.enabled, false);
      await reopened.runOnce();
      assert.equal(calls, 0, "disabled telemetry sends nothing");
      reopened.setEnabled(true);
      await reopened.runOnce();
      assert.ok(calls > 0, "enabling applies live");
      assert.equal(reopened.snapshot.enabled, true);
      const persisted = JSON.parse(readFileSync(join(dir, "telemetry.json"), "utf8")) as {
        enabled: boolean;
      };
      assert.equal(persisted.enabled, true);
    });
  });
});
