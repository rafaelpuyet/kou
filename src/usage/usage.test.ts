import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LanguageModel } from "ai";
import { withUsageCapture } from "../llm/usage.js";
import { withRunScope } from "../tools/run-scope.js";
import { withDir } from "../testing/toolkit.js";
import {
  appendUsage,
  localDay,
  readUsageEntries,
  readUsageSince,
  summarizeUsage,
  type UsageEntry,
} from "./ledger.js";

const scope = { sendRef: { used: false, silent: false } };

function entry(overrides: Partial<UsageEntry>): UsageEntry {
  return {
    at: "2026-01-10T12:00:00.000Z",
    day: "2026-01-10",
    origin: "chat",
    provider: "acme",
    model: "m1",
    outcome: "ok",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    ...overrides,
  };
}

function fakeModel(overrides: Record<string, unknown> = {}): LanguageModel {
  return {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "fake-1",
    supportedUrls: {},
    doGenerate: async () => ({
      content: [],
      finishReason: { unified: "stop" },
      usage: {
        inputTokens: { total: 100, noCache: 60, cacheRead: 30, cacheWrite: 10 },
        outputTokens: { total: 20, text: 20, reasoning: 0 },
      },
      warnings: [],
    }),
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-delta", id: "1", delta: "hi" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop" },
            usage: {
              inputTokens: { total: 10, noCache: 4, cacheRead: 5, cacheWrite: 1 },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
          });
          controller.close();
        },
      }),
    }),
    ...overrides,
  } as unknown as LanguageModel;
}

describe("local usage ledger", () => {
  it("appends, summarizes by day/provider/origin and reads deltas from an offset", async () => {
    await withDir("kou-usage-ledger-", async (dir) => {
      appendUsage(dir, entry({ day: "2026-01-10", sessionId: "s1", inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 2 }));
      appendUsage(dir, entry({ day: "2026-01-10", origin: "routine", routineName: "daily", outcome: "error", errorClass: "rate_limit" }));
      appendUsage(dir, entry({ day: "2026-01-09", sessionId: "s2", provider: "other", model: "n1", inputTokens: 10, outputTokens: 5 }));
      appendUsage(dir, entry({ day: "2026-01-01", origin: "system", provider: "other", model: "n1", inputTokens: 999 }));
      const entries = readUsageEntries(dir);
      assert.equal(entries.length, 4);
      assert.equal(entries[1]?.routineName, "daily");

      const now = new Date(2026, 0, 10, 12);
      const week = summarizeUsage(dir, 7, {
        now,
        sessionNames: new Map([["s1", "Work"]]),
      });
      assert.equal(week.from, localDay(new Date(2026, 0, 4)));
      assert.equal(week.to, "2026-01-10");
      assert.deepEqual(week.totals, {
        requests: 3,
        ok: 2,
        failed: 1,
        inputTokens: 110,
        outputTokens: 25,
        cacheReadTokens: 5,
        cacheWriteTokens: 2,
      });
      assert.deepEqual(week.byDay.map((row) => [row.day, row.requests]), [["2026-01-09", 1], ["2026-01-10", 2]]);
      assert.deepEqual(week.byProviderModel.map((row) => [row.provider, row.model, row.requests]), [
        ["acme", "m1", 2],
        ["other", "n1", 1],
      ]);
      assert.deepEqual(week.byRoutine.map((row) => [row.name, row.failed]), [["daily", 1]]);
      assert.deepEqual(week.bySession.map((row) => [row.sessionId, row.name, row.requests]), [
        ["s2", "s2", 1],
        ["s1", "Work", 1],
      ]);
      assert.deepEqual(week.byOrigin.map((row) => [row.origin, row.requests]), [["chat", 2], ["routine", 1]]);
      const mixed = [["s1", "m1"], ["s1", "m2"], ["s2", "m1"], ["s1", "m1"], [undefined, "m1"]] as const;
      const crossed = summarizeUsage(dir, 0, { now, entries: mixed.map(([sessionId, model]) => entry({ sessionId, model })) });
      assert.deepEqual(crossed.bySessionModel.map((row) => [row.name, row.model, row.requests]), [["s1", "m1", 2], ["s1", "m2", 1], ["s2", "m1", 1]]);
      assert.equal(summarizeUsage(dir, 30, { now }).totals.requests, 4);
      assert.equal(summarizeUsage(dir, 0, { now }).from, null);

      const before = readUsageSince(dir, 0);
      assert.equal(before.entries.length, 4);
      appendUsage(dir, entry({ provider: "new", model: "delta", inputTokens: 7 }));
      const after = readUsageSince(dir, before.nextOffset);
      assert.equal(after.entries.length, 1);
      assert.equal(after.entries[0]?.provider, "new");
      assert.ok(after.nextOffset > before.nextOffset);
    });
  });

  it("logs a failed write without throwing", async () => {
    await withDir("kou-usage-fail-", async (dir) => {
      appendUsage(`${dir}\u0000invalid`, entry({}));
    });
  });
});

describe("model usage wrapper", () => {
  it("records generate and stream tokens, attribution and failures without altering the response", async () => {
    await withDir("kou-usage-wrapper-", async (dir) => {
      const model = withUsageCapture(fakeModel(), { dataDir: dir, provider: "acme", modelId: "m1" });
      const typed = model as unknown as {
        doGenerate(options: unknown): Promise<{ usage: unknown; finishReason?: unknown }>;
        doStream(options: unknown): Promise<{ stream: ReadableStream<Record<string, unknown>> }>;
      };

      const generated = await withRunScope({ ...scope, chatSessionId: "chat-1" }, () =>
        typed.doGenerate({}),
      );
      assert.ok(generated.usage);
      let record = readUsageEntries(dir)[0];
      assert.equal(record?.origin, "chat");
      assert.equal(record?.sessionId, "chat-1");
      assert.equal(record?.provider, "acme");
      assert.equal(record?.model, "m1");
      assert.deepEqual(
        [record?.inputTokens, record?.outputTokens, record?.cacheReadTokens, record?.cacheWriteTokens],
        [100, 20, 30, 10],
      );

      const streamed = await withRunScope({ ...scope, routineName: "daily" }, () =>
        typed.doStream({}),
      );
      const parts: string[] = [];
      const streamReader = streamed.stream.getReader();
      for (;;) {
        const next = await streamReader.read();
        if (next.done) break;
        parts.push(String(next.value["type"]));
      }
      assert.deepEqual(parts, ["text-delta", "finish"]);
      record = readUsageEntries(dir)[1];
      assert.equal(record?.origin, "routine");
      assert.equal(record?.routineName, "daily");
      assert.equal(record?.outcome, "ok");
      assert.deepEqual(
        [record?.inputTokens, record?.outputTokens, record?.cacheReadTokens, record?.cacheWriteTokens],
        [10, 2, 5, 1],
      );

      const failing = withUsageCapture(
        fakeModel({
          doStream: async () => {
            const error = Object.assign(new Error("provider rejected sk-secret"), { statusCode: 401 });
            throw error;
          },
        }),
        { dataDir: dir, provider: "acme", modelId: "m1" },
      ) as unknown as typeof typed;
      await withRunScope({ ...scope, routineName: "daily" }, async () => {
        await assert.rejects(() => failing.doStream({}), /provider rejected/);
      });
      record = readUsageEntries(dir)[2];
      assert.equal(record?.outcome, "error");
      assert.equal(record?.errorClass, "auth");
      assert.equal(JSON.stringify(record).includes("sk-secret"), false);

      const broken = withUsageCapture(
        fakeModel({
          doStream: async () => {
            let first = true;
            return {
              stream: new ReadableStream({
                pull(controller) {
                  if (first) {
                    first = false;
                    controller.enqueue({ type: "text-delta", id: "1", delta: "x" });
                  } else {
                    controller.error(new Error("rate limit exceeded"));
                  }
                },
              }),
            };
          },
        }),
        { dataDir: dir, provider: "acme", modelId: "m1" },
      ) as unknown as typeof typed;
      await assert.rejects(async () => {
        const result = await broken.doStream({});
        const reader = result.stream.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
        }
      }, /rate limit/);
      record = readUsageEntries(dir)[3];
      assert.equal(record?.origin, "system");
      assert.equal(record?.outcome, "error");
      assert.equal(record?.errorClass, "rate_limit");
      assert.equal(readUsageEntries(dir).length, 4);
    });
  });
});
