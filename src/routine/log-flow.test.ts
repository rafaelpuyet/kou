// The structured routine log: status on the run's own log, the bounded hint
// when it is missing, task failures kept apart from runtime errors and skips,
// and how Dreaming's record and evidence reflect each outcome.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { LanguageModel } from "ai";
import { MockLanguageModelV3, convertArrayToReadableStream } from "ai/test";
import { withDir } from "../testing/tmp.js";
import { routineRecord, routineSetupDeps, routineTool, runTool } from "../testing/toolkit.js";
import { saveRoutineJobs } from "./store.js";
import { formatStateForPrompt, loadState } from "./state.js";
import { appendExecution, buildDreamingEvidence, readExecutions, recentResults } from "./executions.js";
import { latestRoutineSession, type RoutineReport } from "./sessions.js";
import { withRunScope } from "../tools/run-scope.js";
import { setupRoutine } from "../app/routine/routine.js";
import { activityPathFor, localDate } from "../memory/journal.js";
import { dreamingDate } from "../memory/dreaming.js";

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const parts = (chunks: readonly unknown[]): never => convertArrayToReadableStream(chunks as never) as never;
const textStream = (text: string) => parts([
  { type: "stream-start", warnings: [] }, { type: "text-start", id: "t0" },
  { type: "text-delta", id: "t0", delta: text }, { type: "text-end", id: "t0" },
  { type: "finish", usage: USAGE, finishReason: { unified: "stop", raw: "stop" } },
]);
const toolCallStream = (name: string, ...inputs: Record<string, unknown>[]) => parts([
  { type: "stream-start", warnings: [] },
  ...inputs.flatMap((input, index) => [
    { type: "tool-input-start", id: `c${index}`, toolName: name },
    { type: "tool-call", toolCallId: `c${index}`, toolName: name, input: JSON.stringify(input) },
  ]),
  { type: "finish", usage: USAGE, finishReason: { unified: "tool-calls", raw: "tool-calls" } },
]);

function providerFor(model: MockLanguageModelV3) {
  return () => ({ kind: "openai-compatible" as const, model: model as unknown as LanguageModel, provider: "test", modelId: "test/model", baseURL: "" });
}

const journalFor = (dir: string) => activityPathFor(dir, localDate(), { memoryDir: "memory" });

/** Runs a routine through a mocked model and returns its outcome plus captured deliveries. */
async function runWithModel(dir: string, model: MockLanguageModelV3, name = "watch") {
  const delivered: string[] = [];
  const routine = await setupRoutine(routineSetupDeps(dir, {
    channels: [{ name: "push", receive: () => undefined, send: async ({ text }: { text: string }) => { delivered.push(text); } }],
    createProviderFor: providerFor(model),
  }));
  try {
    const outcome = await routine.runNow(name);
    return { outcome, delivered, calls: model.doStreamCalls.length };
  } finally { routine.stop(); }
}

describe("the structured routine log", () => {
  it("requires a status for the run's own log and keeps the last own log as the outcome", () =>
    withDir("kou-log-status-", async (dir) => {
      await saveRoutineJobs(dir, [routineRecord({ name: "watch" }), routineRecord({ name: "other" })]);
      const report: RoutineReport = {};
      await withRunScope({ sendRef: { used: false, silent: false }, routineName: "watch", routineReport: report, nonInteractive: true }, async () => {
        const tool = routineTool(dir);
        assert.deepEqual(await runTool(tool, { action: "log", name: "watch", summary: "First." }), { ok: false, error: "routine log requires status success or failed for your own run." });
        assert.deepEqual([report.status, report.summary], [undefined, undefined]);
        assert.equal((await runTool(tool, { action: "log", name: "watch", status: "success", summary: "First." })).ok, true);
        assert.deepEqual([report.status, report.summary], ["success", "First."]);
        assert.equal((await runTool(tool, { action: "log", name: "watch", status: "failed", summary: "Second.\nDetail." })).ok, true);
        assert.deepEqual([report.status, report.summary], ["failed", "Second. Detail."], "the last own log wins");
        assert.equal((await runTool(tool, { action: "log", name: "other", summary: "Note for other." })).ok, true, "another routine may log without a status");
        assert.deepEqual([report.status, report.summary], ["failed", "Second. Detail."], "another routine's log does not touch this run");
      });
      const state = await loadState(dir, "watch");
      assert.deepEqual(state.entries.map((entry) => [entry.summary, entry.status]), [["First.", "success"], ["Second.\nDetail.", "failed"]]);
      assert.match(formatStateForPrompt(state.entries), /\[success\] First\.[\s\S]*\[failed\] Second\./);
      const read = await runTool(routineTool(dir), { action: "get_state", name: "watch" }) as { entries: Array<{ status?: string }> };
      assert.deepEqual(read.entries.map((entry) => entry.status), ["success", "failed"]);
    }));

  it("asks once for the missing log over the same request and keeps the delivery intact", () =>
    withDir("kou-log-hint-", async (dir) => {
      await saveRoutineJobs(dir, [routineRecord({ name: "watch", prompt: "Check the report." })]);
      const prompts: unknown[][] = [], toolSets: string[][] = [];
      let calls = 0;
      const model = new MockLanguageModelV3({
        doStream: async ({ prompt, tools }) => {
          calls += 1;
          prompts.push(prompt as unknown[]);
          toolSets.push((tools ?? []).map((entry) => entry.name));
          if (calls === 1) return { stream: toolCallStream("send_message", { text: "Report ready." }) };
          if (calls === 2) return { stream: toolCallStream("send_message", { text: "Again." }) };
          return { stream: toolCallStream("routine", { action: "log", name: "watch", status: "success", summary: "Report delivered." }) };
        },
      });
      const { outcome, delivered, calls: modelCalls } = await runWithModel(dir, model);
      assert.equal(outcome.ok, true, outcome.error);
      assert.deepEqual([modelCalls, toolSets[0]?.includes("send_message"), toolSets[1]], [3, true, toolSets[0]], "the hint declares the run's tools, so its cached prefix still matches");
      assert.deepEqual(prompts[1]!.slice(0, prompts[0]!.length), prompts[0], "the hint extends the run's request");
      const hint = prompts[1]!.at(-1) as { role: string };
      assert.deepEqual([hint.role, /Call `routine log` now with your own name/.test(JSON.stringify(hint)), /Report ready\./.test(JSON.stringify(prompts[1]))], ["user", true, true], "the hint still sees the closed turn");
      assert.deepEqual(delivered, ["Report ready."], "only the log can act during the hint");
      assert.deepEqual([latestRoutineSession(dir, "watch")?.report?.status, latestRoutineSession(dir, "watch")?.report?.summary], ["success", "Report delivered."]);
      const [execution] = await readExecutions(dir, 1, "watch");
      assert.deepEqual([execution?.ok, execution?.result, execution?.summary], [true, "delivered", "Report delivered."]);
      assert.match(await readFile(journalFor(dir), "utf8"), /\[routine:watch\] Report delivered\./);
      const state = await loadState(dir, "watch");
      assert.deepEqual(state.entries.map((entry) => [entry.summary, entry.status]), [["Report delivered.", "success"]]);
    }));

  it("delivers every valid message of a run together and asks for all of them again when one is invalid", () =>
    withDir("kou-routine-batch-", async (dir) => {
      await saveRoutineJobs(dir, [routineRecord({ name: "watch", prompt: "Check the report." })]);
      const steps = [
        () => toolCallStream("send_message", { text: "Would leak." }, { text: "" }),
        () => toolCallStream("send_message", { text: "First." }, { text: "Second." }),
        () => toolCallStream("routine", { action: "log", name: "watch", status: "success", summary: "Done." }),
      ];
      const model = new MockLanguageModelV3({ doStream: async () => ({ stream: steps.shift()!() }) });
      const { outcome, delivered } = await runWithModel(dir, model);
      assert.deepEqual([outcome.ok, delivered, steps.length], [true, ["First.\n\nSecond."], 0]);
    }));

  it("records a task failure when the run has no log after the hint or logs a failure, and never delivers it", () =>
    withDir("kou-log-missing-", async (dir) => {
      await saveRoutineJobs(dir, [routineRecord({ name: "watch", prompt: "Check the report." })]);
      let missingCalls = 0;
      const missingModel = new MockLanguageModelV3({
        doStream: async () => { missingCalls += 1; return { stream: textStream(missingCalls === 1 ? "All done." : "I forgot.") }; },
      });
      const missing = await runWithModel(dir, missingModel);
      assert.deepEqual([missing.outcome.ok, missing.outcome.failureKind, missing.outcome.error], [false, "task", "watch failed: The routine finished without recording its outcome via routine log."]);
      assert.deepEqual([missing.calls, missing.delivered], [2, []], "the hint runs once and a task failure is not delivered");
      const [execution] = await readExecutions(dir, 1, "watch");
      assert.deepEqual([execution?.ok, execution?.failureKind, execution?.error], [false, "task", missing.outcome.error]);
      const { history } = await runTool(routineTool(dir), { action: "get_state", name: "watch" }) as { history: Array<{ result: string; reason?: string }> };
      assert.deepEqual([history[0]?.result, /without recording its outcome via routine log/.test(history[0]?.reason ?? "")], ["failed", true]);
      assert.doesNotMatch(await readFile(journalFor(dir), "utf8").catch(() => ""), /watch|No work summary/, "no activity report is fabricated for a failed run");

      let failedCalls = 0;
      const failedModel = new MockLanguageModelV3({
        doStream: async () => {
          failedCalls += 1;
          if (failedCalls === 1) return { stream: toolCallStream("routine", { action: "log", name: "watch", status: "failed", summary: "Source unavailable.\nCheck credentials." }) };
          return { stream: textStream("[SILENT]") };
        },
      });
      const failed = await runWithModel(dir, failedModel);
      assert.deepEqual([failed.outcome.failureKind, failed.outcome.error, failed.calls, failed.delivered], ["task", "watch failed: Source unavailable. Check credentials.", 2, []]);
      const [failedExecution] = await readExecutions(dir, 1, "watch");
      assert.deepEqual([failedExecution?.ok, failedExecution?.failureKind, failedExecution?.summary, failedExecution?.error], [false, "task", "Source unavailable. Check credentials.", failed.outcome.error]);
      const state = await loadState(dir, "watch");
      assert.deepEqual(state.entries.map((entry) => [entry.summary, entry.status]), [["Source unavailable.\nCheck credentials.", "failed"]]);
    }));

  it("closes Dreaming with its logged failure or its missing log", () =>
    withDir("kou-log-dreaming-", async (dir) => {
      await saveRoutineJobs(dir, [routineRecord({ name: "dreaming", system: true })]);
      let failedCalls = 0;
      const failedModel = new MockLanguageModelV3({
        doStream: async () => {
          failedCalls += 1;
          if (failedCalls === 1) return { stream: toolCallStream("routine", { action: "log", name: "dreaming", status: "failed", summary: "Could not read the journal." }) };
          return { stream: textStream("[SILENT]") };
        },
      });
      const failed = await runWithModel(dir, failedModel, "dreaming");
      assert.deepEqual([failed.outcome.failureKind, failed.outcome.error], ["task", "dreaming failed: Could not read the journal."]);
      assert.match(await readFile(join(dir, "dreaming", dreamingDate(), "log.md"), "utf8"), /## unfinished model failure: Could not read the journal\./);

      const missingDir = join(dir, "missing");
      await saveRoutineJobs(missingDir, [routineRecord({ name: "dreaming", system: true })]);
      let missingCalls = 0;
      const missingModel = new MockLanguageModelV3({
        doStream: async () => { missingCalls += 1; return { stream: textStream(missingCalls === 1 ? "Nothing to do." : "Still nothing.") }; },
      });
      const missing = await runWithModel(missingDir, missingModel, "dreaming");
      assert.deepEqual([missing.outcome.failureKind, missing.outcome.error, missing.calls], ["task", "dreaming failed: The routine finished without recording its outcome via routine log.", 2], "Dreaming also gets the hint once");
      assert.match(await readFile(join(missingDir, "dreaming", dreamingDate(), "log.md"), "utf8"), /## unfinished missing routine log/);
    }));

  it("separates task failures, runtime errors and skipped runs in Dreaming evidence", () =>
    withDir("kou-log-evidence-", async (dir) => {
      const base = Date.now() - 60_000;
      const at = (offset: number) => new Date(base + offset * 1000).toISOString();
      await appendExecution(dir, { job: "mix", startedAt: at(0), endedAt: at(0), ok: true, result: "delivered", summary: "Sent report." });
      await appendExecution(dir, { job: "mix", startedAt: at(1), endedAt: at(1), ok: false, failureKind: "task", error: "mix failed: Source missing.", summary: "Source missing." });
      await appendExecution(dir, { job: "mix", startedAt: at(2), endedAt: at(2), ok: false, failureKind: "runtime", error: "mix failed: connect timeout" });
      await appendExecution(dir, { job: "mix", startedAt: at(3), endedAt: at(3), ok: false, skipReason: "mix did not run: No model configured" });
      const evidence = await buildDreamingEvidence(dir);
      assert.match(evidence, /- mix: 1 succeeded, 1 failed, 1 errored, 1 skipped; latest skipped at /);
      assert.match(evidence, /Failed means the routine ran but reported it could not complete the task; errored means execution itself failed; skipped means it did not run\./);
      assert.match(evidence, /last issue: mix did not run: No model configured/);
      assert.deepEqual((await recentResults(dir, "mix")).map((run) => run.result), ["skipped", "error", "failed", "delivered"]);
    }));
});
