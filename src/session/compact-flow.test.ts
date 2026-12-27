// The session and its compaction: the conversation is saved and read back whole,
// the middle is summarized at the threshold and only when the summary arrived
// whole, and the limit is the same for every path.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { turnPreflight } from "../agent/preflight.js";
import { DEFAULT_CONTEXT_WINDOW, SUMMARY_SECTIONS, preflightCompaction, tokenTailBudget } from "./compaction.js";
import { compactionLimit } from "./context-window.js";
import { appendMessages, getOrCreateMeta, loadSummaryBody, loadTranscript, loadTranscriptFrom, migrateLegacy, saveSummary } from "./store.js";
import { withDir } from "../testing/tmp.js";

const manyTurns = (n: number) => Array.from({ length: n }, (_, i) => ({ role: "user" as const, content: `turn ${i} with enough filler` }));

describe("saving and reading the conversation", () => {
  it("keeps every message and pages from a cursor without losing the old ones", () =>
    withDir("kou-store-", async (dir) => {
      const turns = ["one", "two", "three", "four"];
      await appendMessages(dir, "kou", turns.map((content) => ({ role: "user" as const, content })));
      assert.deepEqual((await loadTranscript(dir, "kou")).map((m) => m.content), turns);
      assert.deepEqual((await loadTranscriptFrom(dir, "kou", 2)).map((m) => m.content), ["three", "four"]);
      assert.deepEqual(await loadTranscriptFrom(dir, "kou", 99), [], "past the end is empty, not an error");
      await appendMessages(dir, "kou", [{ role: "assistant", content: "five" }]);
      assert.deepEqual((await loadTranscript(dir, "kou")).map((m) => m.content), [...turns, "five"], "the old messages are still there");
    }));
});

describe("compacting", () => {
  it("summarizes the middle with the five sections using the local template and no model", () =>
    withDir("kou-compact-", async (dir) => {
      await appendMessages(dir, "auto", manyTurns(6));
      const outcome = await preflightCompaction({ dataDir: dir, agentId: "auto", system: "S", windowSize: 1 });
      assert.equal(outcome.compacted, true);
      assert.equal(outcome.cursor, 4);
      assert.equal((await getOrCreateMeta(dir, "auto")).cursor, 4);
      const body = await loadSummaryBody(dir, "auto");
      for (const section of SUMMARY_SECTIONS) assert.ok(body.includes(section), section);
      assert.match(body, /Local compaction/);
      assert.equal((await loadTranscriptFrom(dir, "auto", 4)).length, 2, "the tail stays in the prompt");
      assert.match(body, /turn 0 with enough filler/, "the local summary keeps the goal");
    }));

  it("compacts at four fifths up to a 260k window and at 260k for any larger one", () =>
    withDir("kou-window-", async (dir) => {
      for (const [opts, expected] of [[{}, DEFAULT_CONTEXT_WINDOW], [{ contextWindow: 50_000 }, 50_000]] as const) {
        const r = await turnPreflight({ dataDir: dir, agentId: "small", system: "s", newText: "x", ...opts });
        assert.deepEqual([r.contextWindow, r.compacted], [expected, false]);
      }
      const filler = "turn with enough filler to matter ";
      await appendMessages(dir, "kou", Array.from({ length: 12 }, (_, i) => ({ role: "user" as const, content: `${i} ${filler}` })));
      const probe = await turnPreflight({ dataDir: dir, agentId: "kou", system: "system prompt", contextWindow: 10_000_000, newText: "next" });
      const window = Math.ceil(probe.tokensUsed / 0.6);
      const base = { dataDir: dir, agentId: "kou", system: "system prompt", contextWindow: window, newText: "next" };
      assert.equal((await turnPreflight(base)).compacted, false, "60% of the window leaves it alone");
      assert.equal((await turnPreflight({ ...base, contextWindow: Math.ceil(probe.tokensUsed / 0.9) })).compacted, true, "90% compacts");
      assert.deepEqual([50_000, 200_000, 250_000, 260_000, 300_000, 1_000_000].map(compactionLimit), [40_000, 160_000, 200_000, 208_000, 260_000, 260_000]);
    }));

  it("shrinks the tail to leave room for the system prompt and the tools", () => {
    const free = tokenTailBudget(32_000, 0);
    assert.equal(tokenTailBudget(32_000, 1_000), free, "a small reserve does not change the tail");
    assert.ok(tokenTailBudget(32_000, 24_000) < free, "a large system shrinks the tail instead of overflowing");
  });
});

describe("what broke once", () => {
  it("never rewinds the cursor under a summary that covers less", () =>
    withDir("kou-cursor-", async (dir) => {
      await appendMessages(dir, "kou", manyTurns(4));
      await saveSummary(dir, "kou", "covering 3", 3);
      assert.equal((await getOrCreateMeta(dir, "kou")).cursor, 3);
      await saveSummary(dir, "kou", "covering 1", 1);
      assert.equal((await getOrCreateMeta(dir, "kou")).cursor, 3, "the floor only moves forward");
      assert.equal(await loadSummaryBody(dir, "kou"), "covering 1", "the newest body is the stored one");
    }));

  it("migrates the old files once, in order, and keeps accumulating", () =>
    withDir("kou-migrate-", async (dataDir) => {
      const dir = join(dataDir, "sessions", "kou");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "transcript.jsonl"), `{"role":"assistant","content":"second","at":"2026-10-04T01:00:01.000Z"}\n{"role":"user","content":"first","at":"2026-10-04T01:00:00.000Z"}\ncorrupt line\n`, "utf-8");
      await writeFile(join(dir, "meta.json"), JSON.stringify({ cursor: 0 }), "utf-8");
      await writeFile(join(dir, "summary.md"), "old summary\n", "utf-8");
      assert.equal((await migrateLegacy(dataDir)).messages, 2);
      assert.deepEqual((await loadTranscript(dataDir, "kou")).map((m) => m.content), ["first", "second"]);
      assert.equal(await loadSummaryBody(dataDir, "kou"), "old summary\n");
      assert.equal((await migrateLegacy(dataDir)).messages, 0, "the second pass imports nothing");
      assert.equal((await loadTranscript(dataDir, "kou")).length, 2, "and duplicates nothing");
      await appendMessages(dataDir, "kou", [{ role: "user", content: "new" }]);
      assert.equal((await loadTranscript(dataDir, "kou")).length, 3);
    }));

});
