// Multi-action delegate_task: start/send/tail/list/finish over a persistent session,
// goal mode with a reviewer, durable resume after a restart, and delivery to the delegator.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { resumeSubagentRuns, runDelegateTask } from "./delegate-task.js";
import { withRunScope } from "../tools/run-scope.js";
import { until, withDir } from "../testing/toolkit.js";
import { appendMessages, loadTranscript } from "../session/store.js";
import { createSession, listSubagentRuns, saveSubagentRun, type SubagentRun } from "./sessions.js";
import { createTurnCheckpointStore } from "../session/turn-checkpoints.js";
import { subagentResultMessage } from "./delivery.js";
import { UNCERTAIN_TOOL_NOTE } from "../llm/resume.js";
import { defaultSessionId } from "../session/sessions.js";
import { finishRunDelivery } from "./delegate-delivery.js";

  describe("durable subagent runs", () => {
    const run = (sessionId: string, overrides: Partial<SubagentRun> = {}): SubagentRun => ({
      version: 1,
      runId: "run-1",
      sessionId,
      name: "worker",
      owner: "",
      routineOwned: false,
      goalMode: false,
      goal: "task",
      task: "task",
      phase: "working",
      taskStored: true,
      ...overrides,
    });

    it("retries a failed delivery on restart without rerunning the worker", async () => {
      await withDir("kou-delivery-", async (dir) => {
        const parent = defaultSessionId(dir);
        const child = createSession(dir, { id: "child-retry", name: "worker" });
        const outcome = { id: child.id, result: "ready", ok: true, goal: "task" };
        const saved = run(child.id, { parentSessionId: parent, phase: "delivering", outcome, outcomeAt: new Date().toISOString() });
        saveSubagentRun(dir, saved);
        await finishRunDelivery(dir, child, saved, { dataDir: dir, onResult: async () => { throw new Error("write failed"); } });
        assert.equal(listSubagentRuns(dir).length, 1);
        assert.equal(resumeSubagentRuns(dir, { dataDir: dir }), 1);
        await until(() => listSubagentRuns(dir).length === 0);
        assert.equal((await loadTranscript(dir, parent)).filter(m => m.content.includes("ready")).length, 1);
      });
    });

    it("resumes a worker run left in flight, continues from its checkpoint and delivers once", async () => {
      await withDir("kou-resume-worker-", async (dir) => {
        const session = createSession(dir, { id: "child-1", name: "worker" }, "");
        const agentId = `session-${session.id}`;
        await appendMessages(dir, agentId, [{ role: "user", content: "task", at: new Date().toISOString() }]);
        createTurnCheckpointStore(dir).save({
          version: 1,
          turnId: "run-1",
          owner: "subagent",
          sessionId: agentId,
          channel: "subagent",
          user: "me",
          id: "run-1",
          text: "task",
          userMessageStored: true,
          messages: [{ role: "user", content: "task" }],
          calls: [{ id: "call-1", name: "read", input: { path: "a" } }],
        });
        saveSubagentRun(dir, run(session.id, { taskStored: false }));
        let resumedWith: any;
        const outcomes: Array<{ id: string; ok: boolean; result: string; at?: string }> = [];
        const deps = {
          dataDir: dir,
          handleTurn: async (_text: string, ctx: any) => {
            resumedWith = ctx.resume;
            return { text: "done" };
          },
          onResult: async (outcome: { id: string; ok: boolean; result: string }, at?: string) => {
            outcomes.push({ ...outcome, ...(at !== undefined ? { at } : {}) });
          },
        };
        assert.equal(resumeSubagentRuns(dir, deps, (r) => !r.routineOwned), 1);
        await until(() => outcomes.length === 1);
        assert.deepEqual(resumedWith, {
          messages: [{ role: "user", content: "task" }],
          calls: [{ id: "call-1", name: "read", input: { path: "a" } }],
        });
        assert.deepEqual(outcomes.map((o) => [o.id, o.ok, o.result]), [[session.id, true, "done"]]);
        assert.deepEqual(listSubagentRuns(dir), []);
        const messages = await loadTranscript(dir, agentId);
        assert.equal(messages.filter((m) => m.role === "user" && m.content === "task").length, 1);
        // A second boot has nothing left to resume and does not deliver again.
        assert.equal(resumeSubagentRuns(dir, deps, (r) => !r.routineOwned), 0);
        assert.equal(outcomes.length, 1);
      });
    });

    it("resumes a goal from review without re-running the worker", async () => {
      await withDir("kou-resume-goal-", async (dir) => {
        const session = createSession(dir, { id: "goal-1", name: "goal", state: "idle", goal: "build it" }, "");
        const outcome = { id: session.id, goal: "build it", ok: true, result: "partial" };
        saveSubagentRun(dir, run(session.id, {
          runId: "run-g",
          goalMode: true,
          goal: "build it",
          task: "build it",
          nextPrompt: "build it",
          phase: "review",
          outcome,
          outcomeAt: "2026-01-02T03:04:05.000Z",
        }));
        let workers = 0;
        const reviews: Array<{ goal: string; answer: string }> = [];
        const delivered: Array<{ result: string; at?: string }> = [];
        const deps = {
          dataDir: dir,
          handleTurn: async () => { workers += 1; return { text: "must not run" }; },
          review: async (input: { goal: string; answer: string }) => {
            reviews.push({ goal: input.goal, answer: input.answer });
            return { verdict: "completed" as const };
          },
          onResult: async (o: { result: string }, at?: string) => {
            delivered.push({ result: o.result, ...(at !== undefined ? { at } : {}) });
          },
        };
        assert.equal(resumeSubagentRuns(dir, deps, (r) => !r.routineOwned), 1);
        await until(() => delivered.length === 1);
        assert.equal(workers, 0);
        assert.deepEqual(reviews, [{ goal: "build it", answer: "partial" }]);
        assert.deepEqual(delivered, [{ result: "partial", at: "2026-01-02T03:04:05.000Z" }]);
        assert.deepEqual(listSubagentRuns(dir), []);
      });
    });

    it("deduplicates an already-notified outcome and drops a run whose session is gone", async () => {
      await withDir("kou-resume-deliver-", async (dir) => {
        const session = createSession(dir, { id: "child-2", name: "worker" }, "");
        const outcome = { id: session.id, goal: "task", ok: true, result: "done" };
        const at = "2026-01-02T03:04:05.000Z";
        saveSubagentRun(dir, run(session.id, { runId: "run-d", phase: "delivering", outcome, outcomeAt: at }));
        const parent = defaultSessionId(dir);
        await appendMessages(dir, parent, [subagentResultMessage(outcome, at)]);
        let delivered = 0;
        const deps = { dataDir: dir, onResult: async () => { delivered += 1; } };
        assert.equal(resumeSubagentRuns(dir, deps, (r) => !r.routineOwned), 1);
        await until(() => listSubagentRuns(dir).length === 0);
        await delay(20);
        assert.equal(delivered, 0, "the parent already has the tagged notice");
        saveSubagentRun(dir, run("gone", { runId: "run-orphan" }));
        let turns = 0;
        assert.equal(resumeSubagentRuns(dir, { dataDir: dir, handleTurn: async () => { turns += 1; return { text: "x" }; } }, (r) => !r.routineOwned), 0);
        assert.equal(turns, 0);
        assert.deepEqual(listSubagentRuns(dir), []);
      });
    });

    it("send and finish drop the old run so it cannot come back or overwrite the new one", async () => {
      await withDir("kou-resume-cut-", async (dir) => {
        let releaseSecond!: () => void;
        const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
        const signals: AbortSignal[] = [];
        const outcomes: Array<{ result: string }> = [];
        const deps = {
          dataDir: dir,
          handleTurn: (text: string, ctx: any) => {
            signals.push(ctx.signal);
            if (text === "first") {
              return new Promise<{ text: string }>((_resolve, reject) => {
                ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
              });
            }
            return secondGate.then(() => ({ text: "second result" }));
          },
          onResult: async (o: { result: string }) => { outcomes.push(o); },
        };
        const started = await runDelegateTask("start", { prompt: "first" }, deps);
        await until(() => signals.length === 1);
        const firstRunId = listSubagentRuns(dir)[0]?.runId;
        assert.ok(firstRunId);
        await runDelegateTask("send", { sessionId: started.id, prompt: "second" }, deps);
        await until(() => signals.length === 2);
        const current = listSubagentRuns(dir);
        assert.equal(current.length, 1, "only the new run is recorded");
        assert.notEqual(current[0]?.runId, firstRunId);
        releaseSecond();
        await until(() => outcomes.length === 1);
        assert.deepEqual(outcomes.map((o) => o.result), ["second result"]);
        assert.deepEqual(listSubagentRuns(dir), []);
        assert.equal(resumeSubagentRuns(dir, deps, (r) => !r.routineOwned), 0, "a cut run must not resume");
      });

      await withDir("kou-resume-finish-", async (dir) => {
        let signal: AbortSignal | undefined;
        let startedFirst!: () => void;
        const firstStarted = new Promise<void>((resolve) => { startedFirst = resolve; });
        let outcomes = 0;
        const deps = {
          dataDir: dir,
          handleTurn: (_text: string, ctx: any) => {
            signal = ctx.signal;
            startedFirst();
            return new Promise<{ text: string }>((_resolve, reject) => {
              ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
            });
          },
          onResult: async () => { outcomes += 1; },
        };
        const started = await runDelegateTask("start", { prompt: "endless" }, deps);
        await firstStarted;
        assert.equal(listSubagentRuns(dir).length, 1);
        await runDelegateTask("finish", { sessionId: started.id }, deps);
        assert.equal(signal?.aborted, true);
        await delay(20);
        assert.equal(outcomes, 0);
        assert.deepEqual(listSubagentRuns(dir), []);
        assert.equal(resumeSubagentRuns(dir, deps, (r) => !r.routineOwned), 0);
      });
    });

    it("a routine subagent never notifies the parent, and resumes on the fork path with an uncertainty note", async () => {
      await withDir("kou-resume-routine-", async (dir) => {
        const history: string[] = [];
        const forkDeps = {
          dataDir: dir,
          forkFn: async (messages: unknown) => {
            history.push(JSON.stringify(messages));
            return { text: "worker report" };
          },
        };
        let childId = "";
        await withRunScope({ routineName: "daily", sendRef: { used: false, silent: false } }, async () => {
          const started = await runDelegateTask("start", { prompt: "collect results" }, forkDeps);
          childId = started.id ?? "";
          await until(() => listSubagentRuns(dir).length === 0 && history.length === 1);
          assert.ok(started.id);
        });
        assert.deepEqual(await loadTranscript(dir, defaultSessionId(dir)), []);
        const childNotice = await loadTranscript(dir, "session-" + childId);
        assert.match(JSON.stringify(childNotice), /worker report/);

        // Resume a routine-owned run saved by a previous process.
        const session = createSession(dir, { id: "routine-child", name: "worker" }, "daily");
        const agentId = `session-${session.id}`;
        await appendMessages(dir, agentId, [{ role: "user", content: "old task", at: new Date().toISOString() }]);
        saveSubagentRun(dir, run(session.id, { runId: "run-r", owner: "daily", routineOwned: true, task: "old task" }));
        let parentNotified = 0;
        const resumed = resumeSubagentRuns(dir, {
          ...forkDeps,
          onResult: async () => { parentNotified += 1; },
        }, (r) => r.routineOwned);
        assert.equal(resumed, 1);
        await until(() => listSubagentRuns(dir).length === 0 && history.length === 2);
        assert.equal(parentNotified, 0);
        assert.match(history[1]!, new RegExp(UNCERTAIN_TOOL_NOTE.slice(0, 40)));
        assert.deepEqual(await loadTranscript(dir, defaultSessionId(dir)), []);
      });
    });
  });
