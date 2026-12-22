// Multi-action delegate_task: start/send/tail/list/finish over a persistent session,
// goal mode with a reviewer, durable resume after a restart, and delivery to the delegator.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resumeSubagentRuns, runDelegateTask } from "./delegate-task.js";
import { currentRunScope, withRunScope } from "../tools/run-scope.js";
import { Policy } from "../tools/policy.js";
import { fakeSession, runExecute, until, withDir } from "../testing/toolkit.js";
import { appendMessages, listPendingSubagentResults, loadTranscript, recordPendingSubagentResult, removePendingSubagentResult } from "../session/store.js";
import { createBaseTools } from "../tools/registry.js";
import { createSession, listSubagentRuns, saveSubagentRun } from "./sessions.js";
import { createSubagentDelivery } from "./delivery.js";
import { createSession as createChatSession, defaultSessionId } from "../session/sessions.js";

  describe("worker approvals and handoff", () => {
    it("routes worker approvals and handoff to the parent chat session", async () => {
      await withDir("kou-delegate-approval-", async (dir) => {
        const parent = createChatSession(dir, "Parent");
        const hubCalls: Array<{ message: string; runKey: string; target?: string }> = [];
        const hub = {
          request: async (message: string, runKey: string, _signal?: AbortSignal, target?: string) => {
            hubCalls.push({ message, runKey, target });
            return { status: "confirmed" };
          },
        };
        const tools = createBaseTools({
          dataDir: dir,
          policy: new Policy({ dataDir: dir, toolRules: { browser: "ask" } }),
          browser: fakeSession("https://example.test"),
          browserHandoff: hub as never,
        });
        const approvals: Array<{ sessionId: string; signal?: AbortSignal; tool: string; reason: string }> = [];
        let forked = false;
        await withRunScope({ sendRef: { used: false, silent: false }, routineName: "daily", chatSessionId: parent.id }, async () => {
          const started = await runDelegateTask("start", { prompt: "take over the login" }, {
            dataDir: dir,
            activeTools: tools,
            approverFor: (sessionId: string, signal?: AbortSignal) => async (req: { tool: string; reason: string }) => {
              approvals.push({ sessionId, signal, tool: req.tool, reason: req.reason });
              return "once" as const;
            },
            forkFn: async (_messages: unknown, opts: { activeTools: Record<string, unknown> }) => {
              const run = currentRunScope();
              assert.equal(run?.chatSessionId, parent.id);
              assert.equal(run?.worker, true);
              assert.equal(run?.nonInteractive, undefined);
              const out = await runExecute(opts.activeTools["browser"], { action: "handoff", message: "Inicia sesión" });
              assert.equal((out as { status: string }).status, "confirmed");
              forked = true;
              return { text: "worker report" };
            },
          });
          assert.ok(started.id);
          await until(() => forked && listSubagentRuns(dir).length === 0);
        });
        assert.equal(approvals.length, 1);
        assert.deepEqual([approvals[0]?.sessionId, approvals[0]?.tool, /asks for approval/.test(approvals[0]?.reason ?? "")], [parent.id, "browser", true]);
        assert.ok(approvals[0]?.signal instanceof AbortSignal);
        assert.equal(hubCalls.length, 1);
        assert.deepEqual([hubCalls[0]?.message, hubCalls[0]?.target], ["Inicia sesión", parent.id]);
        assert.ok(hubCalls[0]?.runKey.startsWith("subagent-") && hubCalls[0]?.runKey !== parent.id);
      });
    });

    it("keeps the saved parent chat session for a resumed worker's handoff and approval route", async () => {
      await withDir("kou-delegate-approval-resume-", async (dir) => {
        const parent = createChatSession(dir, "Parent");
        const child = createSession(dir, { id: "child-approval", name: "worker" }, "");
        saveSubagentRun(dir, {
          version: 1,
          runId: "run-approval",
          sessionId: child.id,
          name: "worker",
          owner: "",
          parentSessionId: parent.id,
          routineOwned: false,
          goalMode: false,
          goal: "task",
          task: "task",
          phase: "working",
          taskStored: true,
        });
        const hubCalls: Array<{ target?: string }> = [];
        const hub = {
          request: async (_message: string, _runKey: string, _signal?: AbortSignal, target?: string) => {
            hubCalls.push({ target });
            return { status: "confirmed" };
          },
        };
        const tools = createBaseTools({ dataDir: dir, policy: new Policy({ dataDir: dir }), browser: fakeSession("https://example.test"), browserHandoff: hub as never });
        const approverSessions: string[] = [];
        let finished = false;
        assert.equal(resumeSubagentRuns(dir, {
          dataDir: dir,
          activeTools: tools,
          approverFor: (sessionId: string) => {
            approverSessions.push(sessionId);
            return async () => "once" as const;
          },
          forkFn: async (_messages: unknown, opts: { activeTools: Record<string, unknown> }) => {
            assert.equal(currentRunScope()?.chatSessionId, parent.id);
            await runExecute(opts.activeTools["browser"], { action: "handoff", message: "Inicia sesión" });
            return { text: "resumed report" };
          },
          onResult: async () => { finished = true; },
        }, (run) => run.sessionId === child.id), 1);
        await until(() => finished);
        assert.deepEqual(approverSessions, [parent.id]);
        assert.deepEqual(hubCalls, [{ target: parent.id }]);
      });
    });
  });

  describe("subagent result delivery", () => {
    it("delivers the result and its wake-up notice to the delegating session, never to the default session", async () => {
      await withDir("kou-delegate-delivery-", async (dir) => {
        const delegator = createChatSession(dir, "Kou Dev");
        const defaultId = defaultSessionId(dir);
        assert.notEqual(delegator.id, defaultId);
        const scheduled: Array<{ sessionId?: string; text: string }> = [];
        const deliver = createSubagentDelivery({
          persist: (message, notice, sessionId) => recordPendingSubagentResult(dir, sessionId, notice, message),
          schedule: async (message) => {
            scheduled.push({
              ...(message.sessionId !== undefined ? { sessionId: message.sessionId } : {}),
              text: message.text,
            });
          },
          target: () => ({ channel: "console", user: "me" }),
          release: (notice, sessionId) => removePendingSubagentResult(dir, sessionId, notice),
          retry: { signal: new AbortController().signal },
        });
        const notified: string[] = [];
        const deps = {
          dataDir: dir,
          handleTurn: async () => ({ text: "site redesigned" }),
          onResult: async (
            outcome: { id: string; goal: string; ok: boolean; result: string },
            at: string | undefined,
            sessionId: string,
          ) => {
            notified.push(sessionId);
            await deliver(outcome, at, sessionId);
          },
        };
        await withRunScope({ sendRef: { used: false, silent: false }, chatSessionId: delegator.id }, async () => {
          await runDelegateTask("start", { prompt: "redo the site" }, deps);
          await until(() => scheduled.length === 1);
        });
        assert.deepEqual(notified, [delegator.id]);
        assert.deepEqual(scheduled.map((notice) => notice.sessionId), [delegator.id]);
        assert.match(scheduled[0]?.text ?? "", /\[subagent notice\]/);
        const parent = await loadTranscript(dir, delegator.id);
        const result = parent.filter((message) => message.name === "delegate_task");
        assert.equal(result.length, 1);
        assert.match(result[0]?.content ?? "", /site redesigned/);
        assert.deepEqual(await loadTranscript(dir, defaultId), []);
        assert.deepEqual(await listPendingSubagentResults(dir, delegator.id), []);
        assert.deepEqual(await listPendingSubagentResults(dir, defaultId), []);
      });
    });

    it("keeps delivering to the delegating session after a restart", async () => {
      await withDir("kou-delegate-delivery-resume-", async (dir) => {
        const delegator = createChatSession(dir, "Kou Dev");
        const child = createSession(dir, { id: "child-deliver", name: "worker" }, "");
        const outcome = { id: child.id, goal: "task", ok: true, result: "done" };
        const at = "2026-01-02T03:04:05.000Z";
        saveSubagentRun(dir, {
          version: 1,
          runId: "run-deliver",
          sessionId: child.id,
          name: "worker",
          owner: "",
          parentSessionId: delegator.id,
          routineOwned: false,
          goalMode: false,
          goal: "task",
          task: "task",
          phase: "delivering",
          outcome,
          outcomeAt: at,
          taskStored: true,
        });
        const delivered: Array<{ sessionId: string; result: string }> = [];
        const deps = {
          dataDir: dir,
          onResult: async (o: { result: string }, _at: string | undefined, sessionId: string) => {
            delivered.push({ sessionId, result: o.result });
          },
        };
        assert.equal(resumeSubagentRuns(dir, deps, (r) => !r.routineOwned), 1);
        await until(() => delivered.length === 1);
        assert.deepEqual(delivered, [{ sessionId: delegator.id, result: "done" }]);
        assert.deepEqual(await loadTranscript(dir, defaultSessionId(dir)), []);
      });
    });
  });

  describe("model profiles", () => {
    it("runs a session with the chosen profile and rejects unknown ones", async () => {
      await withDir("kou-delegate-profile-", async (dir) => {
        const ctxs: Array<string | undefined> = [];
        const capsSeen: Array<{ vision?: boolean; audio?: boolean; video?: boolean } | undefined> = [];
        const flashCaps = { vision: true, audio: false, video: false };
        const deps = {
          dataDir: dir,
          profileNames: ["deep", "flash"],
          capabilitiesFor: (profile?: string) => profile === "flash" ? flashCaps : { vision: false, audio: true, video: false },
          handleTurn: async (_text: string, ctx: { profile?: string }) => {
            ctxs.push(ctx.profile);
            capsSeen.push(currentRunScope()?.capabilities);
            return { text: "done" };
          },
        };
        const unknown = await runDelegateTask("start", { prompt: "task", profile: "turbo" }, deps);
        assert.equal(unknown.id, undefined);
        assert.match(unknown.error ?? "", /unknown model profile "turbo".*deep, flash/);
        const started = await runDelegateTask("start", { prompt: "task", profile: "flash" }, deps);
        assert.ok(started.id);
        await until(() => ctxs.length === 1);
        assert.deepEqual(ctxs[0], "flash");
        assert.deepEqual(capsSeen[0], flashCaps, "the worker scope carries the session profile's capabilities");
        assert.equal((await runDelegateTask("list", {}, deps)).sessions?.[0]?.profile, "flash");
        await runDelegateTask("send", { sessionId: started.id, prompt: "next" }, deps);
        await until(() => ctxs.length === 2);
        assert.deepEqual(ctxs[1], "flash", "send keeps the session's profile");
        await runDelegateTask("send", { sessionId: started.id, prompt: "third", profile: "deep" }, deps);
        await until(() => ctxs.length === 3);
        assert.deepEqual(ctxs[2], "deep");
        await runDelegateTask("send", { sessionId: started.id, prompt: "fourth", profile: "" }, deps);
        await until(() => ctxs.length === 4);
        assert.equal(ctxs[3], undefined, "an empty profile clears it back to the default model");
        assert.equal((await runDelegateTask("list", {}, deps)).sessions?.[0]?.profile, undefined);
      });
    });

    it("inherits the calling session's profile unless the delegation names one", async () => {
      await withDir("kou-delegate-inherit-", async (dir) => {
        const ctxs: Array<string | undefined> = [];
        const deps = {
          dataDir: dir,
          profileNames: ["deep", "flash"],
          handleTurn: async (_text: string, ctx: { profile?: string }) => {
            ctxs.push(ctx.profile);
            return { text: "done" };
          },
        };
        await withRunScope({ sendRef: { used: false, silent: false }, modelProfile: "deep" }, async () => {
          await runDelegateTask("start", { prompt: "inherited" }, deps);
          await runDelegateTask("start", { prompt: "explicit", profile: "flash" }, deps);
          await runDelegateTask("start", { prompt: "default", profile: "" }, deps);
        });
        await until(() => ctxs.length === 3);
        assert.deepEqual([...ctxs].sort(), ["deep", "flash", undefined]);
      });
    });

    it("passes the session's profile to the reviewer, the fork and a resumed run", async () => {
      await withDir("kou-delegate-profile-review-", async (dir) => {
        const reviews: Array<string | undefined> = [];
        let finish!: () => void;
        const finished = new Promise<void>((resolve) => { finish = resolve; });
        await runDelegateTask("start", { prompt: "build the site", goal: true, profile: "flash" }, {
          dataDir: dir,
          profileNames: ["flash"],
          handleTurn: async () => ({ text: "done" }),
          review: async (input: { profile?: string }) => {
            reviews.push(input.profile);
            finish();
            return { verdict: "completed" as const };
          },
        });
        await finished;
        assert.deepEqual(reviews, ["flash"]);
      });
      await withDir("kou-delegate-profile-fork-", async (dir) => {
        let forked: string | undefined;
        let built: string | undefined;
        let done!: () => void;
        const finished = new Promise<void>((resolve) => { done = resolve; });
        const started = await runDelegateTask("start", { prompt: "collect", profile: "flash" }, {
          dataDir: dir,
          profileNames: ["flash"],
          buildSystem: async (_names, profile) => { built = profile; return "system"; },
          forkFn: async (_messages: unknown, opts: { profile?: string; onToolStep?: (m: unknown[]) => Promise<void> }) => {
            forked = opts.profile;
            await opts.onToolStep?.([{ role: "assistant", content: "worker report", at: new Date().toISOString() }]);
            done();
            return { text: "worker report" };
          },
        });
        await finished;
        assert.equal(built, "flash");
        assert.equal(forked, "flash");
        const tail = await runDelegateTask("tail", { sessionId: started.id }, { dataDir: dir });
        assert.match(tail.text ?? "", /worker report/);
      });
      await withDir("kou-delegate-profile-resume-", async (dir) => {
        const session = createSession(dir, { id: "profiled-child", name: "worker", profile: "flash" });
        await appendMessages(dir, `session-${session.id}`, [{ role: "user", content: "old task", at: new Date().toISOString() }]);
        saveSubagentRun(dir, {
          version: 1, runId: "run-p", sessionId: session.id, name: "worker", owner: "", routineOwned: false,
          goalMode: false, goal: "old task", task: "old task", phase: "working", taskStored: true,
        });
        let resumedProfile: string | undefined;
        let turns = 0;
        const resumed = resumeSubagentRuns(dir, {
          dataDir: dir,
          profileNames: ["flash"],
          handleTurn: async (_text: string, ctx: { profile?: string }) => {
            turns += 1;
            resumedProfile = ctx.profile;
            return { text: "resumed" };
          },
        }, (r) => !r.routineOwned);
        assert.equal(resumed, 1);
        await until(() => turns === 1);
        assert.equal(resumedProfile, "flash");
      });
    });
  });
