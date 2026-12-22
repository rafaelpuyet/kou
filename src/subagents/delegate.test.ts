// Multi-action delegate_task: start/send/tail/list/finish over a persistent session,
// goal mode with a reviewer, durable resume after a restart, and delivery to the delegator.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { asSchema } from "ai";
import { setTimeout as delay } from "node:timers/promises";
import { filterDelegateTaskTools, runDelegateTask } from "./delegate-task.js";
import { currentRunScope, withRunScope } from "../tools/run-scope.js";
import { currentProviderSessionKey } from "../llm/provider-fetch.js";
import { Policy } from "../tools/policy.js";
import { runExecute, until, withDir } from "../testing/toolkit.js";
import { loadTranscript } from "../session/store.js";
import { createBaseTools, createDelegateTaskTool } from "../tools/registry.js";

describe("delegate_task", () => {
  it("excludes recursion, calls and user communication, keeps computer, limits routines to inspection and narrows by allowedTools", async () => {
    const active = { read: {}, write: {}, delegate_task: {}, send_message: {}, routine: {}, call: {}, clarify: {}, widget: {}, speak: {}, computer: {} } as any;
    const result = filterDelegateTaskTools(active);
    for (const name of ["delegate_task", "send_message", "call", "clarify", "widget", "speak"]) {
      assert.ok(!(name in result), name);
    }
    assert.ok("computer" in result, "worker subagents keep computer");
    const routine = filterDelegateTaskTools({ routine: { execute: async (input: unknown) => input } as never })["routine"];
    assert.deepEqual(await runExecute(routine, { action: "get_state", name: "daily" }), { action: "get_state", name: "daily" });
    for (const action of ["create", "edit", "pause", "log", "run", "delete"]) {
      assert.match(JSON.stringify(await runExecute(routine, { action })), /Only list and get_state/);
    }
    assert.deepEqual(Object.keys(filterDelegateTaskTools({ read: {}, write: {}, bash: {} } as any, ["read"])), ["read"]);
  });

  it("starts, lists, tails and finishes a session, rejects bad input and caps at ten sessions", async () => {
    await withDir("kou-delegate-lifecycle-", async (dir) => {
      const policy = new Policy({ dataDir: dir });
      let receive!: (prompt: string) => void;
      const prompt = new Promise<string>((resolve) => { receive = resolve; });
      const delegate = createDelegateTaskTool({ dataDir: dir, policy }, {
        handleTurn: async (text) => { receive(text); return { text: "done" }; },
      });
      const schema = await asSchema(delegate.inputSchema).jsonSchema;
      assert.doesNotMatch(JSON.stringify(schema), /"skills":/);
      const result = await runExecute(delegate, { action: "start", prompt: "Check the logs", context: "Use the search skill" }) as Awaited<ReturnType<typeof runDelegateTask>>;
      assert.ok(result.id);
      assert.match(await prompt, /Goal: Check the logs\n\nContext:\nUse the search skill/);
      const listed = await runDelegateTask("list", {}, { dataDir: dir });
      assert.equal(listed.sessions?.[0]?.id, result.id);
      assert.ok(!Object.hasOwn(listed.sessions![0]!, "skills"));
      assert.ok((await runDelegateTask("tail", { sessionId: result.id }, { dataDir: dir })).text);
      for (const [action, args] of [["start", {}], ["tail", {}], ["send", {}], ["send", { sessionId: "x" }], ["bogus", {}]] as const) {
        assert.ok((await runDelegateTask(action, args, { dataDir: dir })).error, action);
      }
      assert.match((await runDelegateTask("bogus", {}, { dataDir: dir })).error ?? "", /unknown action/);
      assert.match((await runDelegateTask("finish", { sessionId: result.id }, { dataDir: dir })).text ?? "", /deleted/);
      assert.equal((await runDelegateTask("list", {}, { dataDir: dir })).sessions?.length, 0);

      const deps = { dataDir: dir, handleTurn: async () => ({ text: "done" }) };
      for (let i = 0; i < 10; i += 1) assert.ok((await runDelegateTask("start", { prompt: `task ${i}` }, deps)).id);
      const eleventh = await runDelegateTask("start", { prompt: "one too many" }, deps);
      assert.equal(eleventh.id, undefined);
      assert.match(eleventh.error ?? "", /limit reached/);
    });
  });

  it("send cuts the run in flight and starts a new one without recording an error", async () => {
    await withDir("kou-delegate-cut-", async (dir) => {
      const signals: AbortSignal[] = [];
      const deps = {
        dataDir: dir,
        handleTurn: (text: string, ctx: any) => {
          signals.push(ctx.signal);
          return new Promise<{ text: string }>((resolve, reject) => {
            ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
            if (text.startsWith("second")) resolve({ text: "ok" });
          });
        },
      };
      const started = await runDelegateTask("start", { prompt: "first run" }, deps);
      await until(() => signals.length === 1);
      assert.equal((await runDelegateTask("list", {}, deps)).sessions?.[0]?.state, "running");
      await runDelegateTask("send", { sessionId: started.id, prompt: "second run" }, deps);
      await until(() => signals.length === 2);
      assert.equal(signals[0]?.aborted, true, "the first run must be cut");
      assert.equal(signals[1]?.aborted, false, "the new run must be alive");
      const list = await runDelegateTask("list", {}, deps);
      assert.equal(list.sessions?.[0]?.lastError, "");
      assert.equal(list.sessions?.[0]?.state, "idle");
    });
  });

  it("runs the child through handleTurn with its own transcript and keeps a routine subagent private and tagged", async () => {
    await withDir("kou-delegate-pipeline-", async (dir) => {
      const seen: string[] = [];
      let recorded = false;
      const deps = {
        dataDir: dir,
        handleTurn: async (text: string, ctx: any) => {
          seen.push(text);
          await ctx.onMessages([{ role: "assistant", content: "answer", at: new Date().toISOString() }]);
          recorded = true;
          return { text: "answer" };
        },
      };
      const started = await runDelegateTask("start", { prompt: "inspect the repo" }, deps);
      await until(() => recorded);
      assert.deepEqual(seen, ["inspect the repo"]);
      const tail = await runDelegateTask("tail", { sessionId: started.id }, deps);
      assert.match(tail.text ?? "", /inspect the repo/);
      assert.match(tail.text ?? "", /answer/);
    });

    await withDir("kou-delegate-routine-", async (dir) => withRunScope({ routineName: "daily", sendRef: { used: false, silent: false } }, async () => {
      let names: string[] = [];
      const history: string[] = [];
      const providerKeys: Array<string | undefined> = [];
      const runIds: Array<string | undefined> = [];
      const policy = new Policy({ dataDir: dir });
      const offered = createBaseTools({ dataDir: dir, policy, sendRef: { used: false, silent: false }, reactRef: {} });
      const tools = { ...offered, wait_for_responses: offered["read"]! };
      const deps = {
        dataDir: dir,
        activeTools: tools,
        forkFn: async (_messages: unknown, opts: { activeTools: typeof offered }) => {
          names = Object.keys(opts.activeTools);
          history.push(JSON.stringify(_messages));
          providerKeys.push(currentProviderSessionKey());
          runIds.push(currentRunScope()?.sessionId);
          return { text: "worker report" };
        },
      };
      const started = await runDelegateTask("start", { prompt: "collect results" }, deps);
      await until(() => history.length === 1);
      const search = () => runExecute(offered["search_history"], { view: "transcript", keyword: "worker report" });
      assert.match(JSON.stringify(await search()), /worker report/);
      const other = (routineName?: string) => withRunScope({ routineName, sendRef: { used: false, silent: false } }, async () => {
        assert.deepEqual((await runDelegateTask("list", {}, deps)).sessions, []);
        assert.doesNotMatch(JSON.stringify(await search()), /worker report/);
        for (const action of ["tail", "send", "finish"]) {
          assert.match((await runDelegateTask(action, { sessionId: started.id, prompt: "other" }, deps)).error ?? "", /not found/);
        }
      });
      await other();
      await other("another");
      assert.deepEqual(await loadTranscript(dir, "kou"), []);
      const tail = await runDelegateTask("tail", { sessionId: started.id }, deps);
      assert.match(tail.text ?? "", /\[subagent-result:.*worker report/s);
      await runDelegateTask("send", { sessionId: started.id, prompt: "check the evidence" }, deps);
      await until(() => history.length === 2);
      assert.deepEqual(await loadTranscript(dir, "kou"), []);
      assert.match(history[1]!, /collect results.*worker report.*check the evidence/);
      assert.deepEqual(providerKeys, [`worker:session-${started.id}`, `worker:session-${started.id}`],
        "both fork rounds reuse the worker session cache identity");
      assert.ok(runIds.every((id) => id?.startsWith("subagent-")) && runIds[0] !== runIds[1],
        "each fork round keeps its own run identity for browser tabs and handoffs");
      assert.ok(names.includes("read"));
      for (const name of ["send_message", "call", "clarify", "wait_for_responses", "widget", "speak"]) {
        assert.ok(!names.includes(name), name);
      }
    }));
  });

  it("loops the same goal session with reviewer feedback until approved and delivers one result", async () => {
    await withDir("kou-goal-loop-", async (dir) => {
      const prompts: string[] = [];
      const reviews: Array<{ goal: string; answer: string }> = [];
      const outcomes: Array<{ id: string; goal: string; ok: boolean; result: string }> = [];
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      const deps = {
        dataDir: dir,
        handleTurn: async (text: string) => {
          prompts.push(text);
          return { text: prompts.length === 1 ? "partial" : "complete" };
        },
        review: async (input: { goal: string; answer: string }) => {
          reviews.push({ goal: input.goal, answer: input.answer });
          if (reviews.length === 1) return { verdict: "incomplete" as const, feedback: "finish the remaining step" };
          return { verdict: "completed" as const };
        },
        onResult: async (outcome: (typeof outcomes)[number]) => { outcomes.push(outcome); finish(); },
      };
      const started = await runDelegateTask("start", { prompt: "build the report", goal: true }, deps);
      await finished;
      assert.deepEqual(prompts, ["build the report", "finish the remaining step"]);
      assert.deepEqual(reviews, [
        { goal: "build the report", answer: "partial" },
        { goal: "build the report", answer: "complete" },
      ]);
      assert.equal(outcomes.length, 1);
      assert.deepEqual(
        [outcomes[0]?.id, outcomes[0]?.goal, outcomes[0]?.ok, outcomes[0]?.result],
        [started.id, "build the report", true, "complete"],
      );
      const tail = await runDelegateTask("tail", { sessionId: started.id }, deps);
      assert.match(tail.text ?? "", /build the report/);
      assert.match(tail.text ?? "", /finish the remaining step/);
    });
  });

  it("ends the goal when the reviewer aborts or fails, and normal mode never calls the reviewer", async () => {
    for (const [label, review, pattern] of [
      ["aborted", async () => ({ verdict: "aborted" as const, feedback: "needs a paid domain" }), /Goal aborted by the reviewer: needs a paid domain/],
      ["failed", async () => { throw new Error("reviewer offline"); }, /The reviewer failed: reviewer offline/],
    ] as const) {
      await withDir(`kou-goal-${label}-`, async (dir) => {
        let outcome: { ok: boolean; result: string } | undefined;
        let finish!: () => void;
        const finished = new Promise<void>((resolve) => { finish = resolve; });
        await runDelegateTask("start", { prompt: "build the site", goal: true }, {
          dataDir: dir,
          handleTurn: async () => ({ text: "I stopped" }),
          review,
          onResult: async (o) => { outcome = o; finish(); },
        });
        await finished;
        assert.equal(outcome?.ok, false, label);
        assert.match(outcome?.result ?? "", pattern, label);
      });
    }
    await withDir("kou-normal-mode-", async (dir) => {
      let reviewed = 0;
      let outcome: { goal: string; ok: boolean } | undefined;
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      await runDelegateTask("start", { prompt: "quick task" }, {
        dataDir: dir,
        handleTurn: async () => ({ text: "done" }),
        review: async () => { reviewed += 1; return { verdict: "completed" as const }; },
        onResult: async (o) => { outcome = o; finish(); },
      });
      await finished;
      assert.equal(reviewed, 0, "goal defaults to false");
      assert.deepEqual([outcome?.goal, outcome?.ok], ["quick task", true]);
    });
  });

  it("a send in a goal session replaces the whole goal, keeps the history and cuts the run in flight", async () => {
    await withDir("kou-goal-send-", async (dir) => {
      const signals: AbortSignal[] = [];
      const reviews: string[] = [];
      let startedFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => { startedFirst = resolve; });
      let outcome: { ok: boolean; result: string; goal: string } | undefined;
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      const deps = {
        dataDir: dir,
        handleTurn: (text: string, ctx: any) => {
          signals.push(ctx.signal);
          if (text === "old goal") {
            startedFirst();
            return new Promise<{ text: string }>((_resolve, reject) => {
              ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
            });
          }
          return Promise.resolve({ text: "new result" });
        },
        review: async (input: { goal: string }) => {
          reviews.push(input.goal);
          return { verdict: "completed" as const };
        },
        onResult: async (o: typeof outcome) => { outcome = o; finish(); },
      };
      const started = await runDelegateTask("start", { prompt: "old goal", goal: true }, deps);
      await firstStarted;
      await runDelegateTask("send", { sessionId: started.id, prompt: "new goal" }, deps);
      await finished;
      assert.equal(signals.length, 2);
      assert.equal(signals[0]?.aborted, true, "the previous goal run is cut");
      assert.deepEqual(reviews, ["new goal"]);
      assert.deepEqual([outcome?.ok, outcome?.goal, outcome?.result], [true, "new goal", "new result"]);
      assert.equal((await runDelegateTask("list", {}, deps)).sessions?.[0]?.goal, "new goal");
      const tail = await runDelegateTask("tail", { sessionId: started.id }, deps);
      assert.match(tail.text ?? "", /old goal/);
      assert.match(tail.text ?? "", /new goal/);
    });
  });

  it("finish cancels the running goal and deletes the session without delivering a result", async () => {
    await withDir("kou-goal-finish-", async (dir) => {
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
        review: async () => { throw new Error("must not review"); },
        onResult: async () => { outcomes += 1; },
      };
      const started = await runDelegateTask("start", { prompt: "endless goal", goal: true }, deps);
      await firstStarted;
      const result = await runDelegateTask("finish", { sessionId: started.id }, deps);
      assert.match(result.text ?? "", /deleted/);
      assert.equal(signal?.aborted, true);
      assert.equal((await runDelegateTask("list", {}, deps)).sessions?.length, 0);
      await delay(20);
      assert.equal(outcomes, 0, "cancelled goal delivers no result");
    });
  });
});
