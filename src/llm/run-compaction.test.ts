// A run that calls tools for hours: its context is summarized between steps in every path that
// can run long, and the work goes on with the assignment, the notes and the latest results.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MockLanguageModelV3 } from "ai/test";
import { tool, type LanguageModel } from "ai";
import { z } from "zod";
import { runRoutineModel } from "../app/routine/routine-model.js";
import { createHandleTurn } from "../app/turn/turn.js";
import { depsFor, parts, textStream, toolCallStream } from "../app/turn/turn-test-helpers.js";
import { beginRoutineSession, latestRoutineSession } from "../routine/sessions.js";
import { fork } from "../session/forks.js";
import { loadTranscript } from "../session/index.js";
import { withDir } from "../testing/tmp.js";

const SUMMARY = "# Goal\nCompare the shops. Shops A and B were already read.";
const ASSIGNMENT = "Compare the prices of five shops and tell me the cheapest one";
const search = tool({ description: "search", inputSchema: z.object({ q: z.string() }), execute: async ({ q }) => `result for ${q}${" price list".repeat(6_000)}` });

/** Searches `searches` times, reporting `used` input tokens on the third call, then answers. */
function longRun(searches: number, summaryFails = false, staysOver = false) {
  let asked = 0;
  const summaries: number[] = [];
  const model: MockLanguageModelV3 = new MockLanguageModelV3({
    doStream: async (request) => {
      if (request.toolChoice?.type === "none") {
        summaries.push(model.doStreamCalls.length - 1);
        if (summaryFails) throw new Error("summary refused");
        return { stream: textStream(SUMMARY) };
      }
      asked += 1;
      if (asked > searches) return { stream: textStream("Shop C is the cheapest") };
      const total = asked === 3 || (staysOver && asked > 3) ? 290_000 : 20_000;
      return { stream: parts([
        { type: "stream-start", warnings: [] },
        { type: "tool-call", toolCallId: `s${asked}`, toolName: "search", input: JSON.stringify({ q: `shop ${asked}` }) },
        { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage: {
          inputTokens: { total, noCache: total, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 },
        } },
      ]) };
    },
  });
  return { model, summaries };
}

const callsOf = (prompt: unknown): string[] => [...JSON.stringify(prompt).matchAll(/"type":"tool-call","toolCallId":"(s\d)"/g)].map((m) => m[1]!);
const resultsOf = (prompt: unknown): string[] => [...JSON.stringify(prompt).matchAll(/"type":"tool-result","toolCallId":"(s\d)"/g)].map((m) => m[1]!);

function assertCompactedOnce({ model, summaries }: ReturnType<typeof longRun>): void {
  assert.deepEqual(summaries, [3], "one summary, right after the step that crossed the limit");
  const [before, summary, after, next] = model.doStreamCalls.slice(2, 6).map((call) => call.prompt);
  assert.ok(JSON.stringify(summary).startsWith(JSON.stringify(before).slice(0, -1)), "the summary reads the same cached prefix");
  const text = JSON.stringify(after);
  assert.ok(text.includes("Shops A and B were already read"), "the run continues from its notes");
  assert.equal(text.split(ASSIGNMENT).length - 1, 1, "the assignment stays word for word, once");
  assert.deepEqual(callsOf(after), resultsOf(after), "no result without its call");
  assert.ok(resultsOf(after).includes("s3"), "the latest result is kept whole");
  assert.ok(JSON.stringify(next).startsWith(JSON.stringify(after).slice(0, -1)), "later steps only append to the summarized context");
}

describe("a run that outgrows the context limit", () => {
  it("is summarized between steps in routines, chats and subagents", () =>
    withDir("kou-run-compact-", async (dir) => {
      const routine = longRun(5);
      const session = beginRoutineSession(dir, "prices");
      const choice = { model: "test/model", fallback: "", contextWindowOverride: 1_000_000 };
      const text = await runRoutineModel(() => choice, "S", ASSIGNMENT, { search }, {
        dataDir: dir, session, createProviderFor: depsFor(dir, routine.model).createProviderFor,
      });
      assert.equal(text, "Shop C is the cheapest");
      assertCompactedOnce(routine);
      assert.ok(JSON.stringify(latestRoutineSession(dir, "prices")?.messages).includes("Shops A and B"), "a restart resumes the short context");

      const worker = longRun(5);
      const report = await fork([{ role: "user", content: ASSIGNMENT }], {
        model: worker.model as unknown as LanguageModel, activeTools: { search }, maxSteps: 20, timeoutMs: 0, unattended: true, onToolStep: async () => undefined,
      });
      assert.equal(report.text, "Shop C is the cheapest");
      assertCompactedOnce(worker);

      const chat = longRun(5);
      const deps = depsFor(dir, chat.model);
      const reply = await createHandleTurn({ ...deps, tools: { ...deps.tools, search } })(ASSIGNMENT, { user: "me", signal: new AbortController().signal, onMessages: async () => undefined });
      assert.equal(reply.text, "Shop C is the cheapest");
      assertCompactedOnce(chat);
      const stored = reply.messages?.filter((m) => m.role === "tool").length;
      assert.equal(stored, 5, "the saved conversation keeps every step");
    }));

  it("goes on when the summary fails and retries before the next model call", async () => {
    const run = longRun(4, true, true);
    const report = await fork([{ role: "user", content: ASSIGNMENT }], {
      model: run.model as unknown as LanguageModel, activeTools: { search }, maxSteps: 20, timeoutMs: 0,
    });
    assert.equal(report.text, "Shop C is the cheapest");
    assert.equal(run.summaries.length, 2);
  });

  it("drops a single oversized round instead of skipping compaction", async () => {
    const run = longRun(1);
    const report = await fork([{ role: "user", content: ASSIGNMENT }], {
      model: run.model as unknown as LanguageModel, activeTools: { search }, contextWindow: 10_000, maxSteps: 20, timeoutMs: 0,
    });
    assert.equal(report.text, "Shop C is the cheapest");
    assert.equal(run.summaries.length, 1);
    assert.ok(!JSON.stringify(run.model.doStreamCalls[2]!.prompt).includes("price list"), "the next call starts from the notes and the assignment");
  });
});
