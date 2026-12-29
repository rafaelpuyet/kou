// Running routines by flow: waking, locking and recovery, output, delivery and the cut.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeSession, LOGIN_FIELDS, platform, routineDeps, routineRecord, routineSetupDeps, routineTool, runTool, seedLogin, until, withDir, withVaultKey } from "../testing/toolkit.js";
import type { BrowserHandoffHub } from "../tools/browser/browser-handoff.js";
import { isGone } from "../testing/pid.js";
import { createSession, defaultSessionId, deleteSession, loadTranscript } from "../session/index.js";
import { createRoutineNotify, setupRoutine } from "../app/routine/routine.js";
import type { TurnError } from "../gateway/turn-error.js";
import { CHAT_SESSION_ID } from "../app/config.js";
import { runRoutineTick, syncRoutineRegistry, type RoutineRunnerDeps } from "./runner.js";
import { RoutineRegistry } from "./registry.js";
import { readExecutions } from "./executions.js";
import { loadRoutineJobs, saveRoutineJobs } from "./store.js";
import { SILENT_TOKEN } from "../tools/send-message.js";
import { Policy } from "../tools/policy.js";
import { activeRoutineSession, saveRoutineSession } from "./sessions.js";
import { loadState } from "./state.js";
import { formatRoutineTiming } from "./jobs.js";

describe("the output", () => {
  it("tells a scheduled run when it was due and when it started, flagging a late start", () =>
    withDir("kou-run-timing-", async (dir) => {
      assert.equal(formatRoutineTiming(new Date(2026, 11, 17, 9, 0, 0), new Date(2026, 11, 17, 9, 0, 40)), "## Run timing\nScheduled to run at 2026-12-17 09:00; started at 2026-12-17 09:00.");
      const seen: string[] = [];
      const { deps } = routineDeps(dir, { execute: async (_job, message) => { seen.push(message); return SILENT_TOKEN; } });
      await runRoutineTick(routineRecord({ name: "timed" }), deps, { scheduledAt: new Date(Date.now() - 3 * 3_600_000) });
      assert.match(seen[0] ?? "", /## Run timing\nScheduled to run at \d{4}-\d{2}-\d{2} \d{2}:\d{2}; started at .*late; /);
      seen.length = 0;
      await runRoutineTick(routineRecord({ name: "manual" }), deps);
      assert.doesNotMatch(seen[0] ?? "", /## Run timing/);
    }));

  it("delivers a prepared one-shot verbatim without needing a model and previews it without sending", () =>
    withDir("kou-routine-prepared-", async (dir) => {
      const message = "The report is ready.\n[SILENT]", schedule = { kind: "once", runAt: "2020-01-01T00:00:00.000Z" };
      const tool = routineTool(dir, { getModelError: () => "No model configured" });
      const data = { action: "create", name: "prepared", schedule, message, sessionId: defaultSessionId(dir) };
      assert.deepEqual([(await runTool(tool, { ...data, prompt: "Rewrite this reminder." }))["ok"], (await runTool(tool, data))["ok"], (await runTool(tool, { action: "run", name: "prepared" }))["output"]], [false, true, message]);
      const delivered: string[] = [];
      const routine = await setupRoutine(routineSetupDeps(dir, { getModelError: () => "No model configured", channels: [{ name: "push", receive: () => undefined, send: async (out: { text: string }) => { delivered.push(out.text); } }] }));
      try {
        await routine.tickOnce(); await routine.tickOnce();
        assert.deepEqual([delivered, (await loadRoutineJobs(dir)).some((job) => job.name === "prepared")], [[message], false]);
      } finally { routine.stop(); }
    }));

  it("reports an uncertain prepared delivery after restart without rewriting or sending it again", () =>
    withDir("kou-routine-delivery-uncertain-", async (dir) => {
      const job = routineRecord({ name: "prepared-uncertain", schedule: { kind: "once", runAt: "2020-01-01T00:00:00.000Z" }, prompt: "", message: "Prepared notice" });
      await saveRoutineJobs(dir, [job]);
      saveRoutineSession(dir, { id: "prepared-uncertain", job: "prepared-uncertain", definition: job, phase: "delivering", output: "Prepared notice" });
      let reported = 0;
      const { deps } = routineDeps(dir);
      const result = await runRoutineTick(job, {
        ...deps, recoverSessions: true,
        notify: async () => { assert.fail("an uncertain delivery must not be replayed"); },
        execute: async () => { assert.fail("prepared text must not go through a model"); },
        reportError: () => { reported++; },
      });
      assert.deepEqual([result.ok, /could not be confirmed/.test(result.message), reported, activeRoutineSession(dir, "prepared-uncertain")], [false, true, 1, undefined]);
    }));

  it("ends Dreaming quietly on silence and keeps its text as a note, and speaks only to escalate", () =>
    withDir("kou-run-output-", async (dir) => {
      const dreaming = routineRecord({ name: "dreaming", system: true });
      const quiet = routineDeps(dir, { execute: async () => SILENT_TOKEN });
      const silent = await runRoutineTick(dreaming, quiet.deps);
      assert.deepEqual([silent.ok, silent.silent, silent.delivered, quiet.notes.length], [true, true, false, 0]);
      const spoken = routineDeps(dir, { execute: async () => "The domain expires tomorrow." });
      const said = await runRoutineTick(dreaming, spoken.deps);
      assert.deepEqual([said.ok, said.silent, said.delivered, spoken.notes], [true, true, false, []], "never a message at four in the morning");
      assert.match((await loadTranscript(dir, "kou")).at(-1)?.content ?? "", /^\[routine:dreaming @ .+?\] Dreaming note: The domain expires tomorrow\./);

      const once = routineRecord({ name: "once-check", schedule: { kind: "once", runAt: "2026-01-01T00:00:00Z" } });
      const quietOnce = routineDeps(dir, { execute: async () => SILENT_TOKEN });
      const one = await runRoutineTick(once, quietOnce.deps);
      assert.deepEqual([one.ok, one.silent, one.delivered, quietOnce.notes.length], [true, true, false, 0]);
      assert.deepEqual((await loadState(dir, once.name!)).entries, []);

      const beforeSilence = (await loadTranscript(dir, "kou")).length;
      for (const token of [SILENT_TOKEN, "SILENT", "NO_REPLY", "NO REPLY"]) {
        const { deps, notes } = routineDeps(dir, { execute: async () => token });
        const r = await runRoutineTick(routineRecord({ prompt: "Process the backlog and report urgent findings." }), deps);
        assert.deepEqual([r.ok, r.silent, r.delivered, notes.length], [true, true, false, 0], token);
      }
      assert.equal((await loadTranscript(dir, "kou")).length, beforeSilence, "silence never reaches the transcript");
      const escalate = routineDeps(dir, { execute: async () => "need a decision" });
      const r = await runRoutineTick(routineRecord(), escalate.deps);
      assert.deepEqual([r.delivered, escalate.notes], [true, ["need a decision"]]);
      assert.match((await loadTranscript(dir, "kou")).at(-1)?.content ?? "", /^\[routine:watchdog @ .+?\] Delivered to user: need a decision/);
    }));

  it("keeps a failure in the run log and the agent's conversation, never as a chat message or actionable error card", () =>
    withDir("kou-run-failure-", async (dir) => {
      const cases: Array<[string, Partial<RoutineRunnerDeps>, ReturnType<typeof routineRecord>, RegExp]> = [
        ["worker", { execute: async () => { throw new Error("worker boom"); } }, routineRecord(), /watchdog failed: worker boom/],
        ["preflight", { readSkill: async () => { throw new Error("missing skill"); } }, routineRecord({ skills: ["missing"] }), /\(preflight\) missing skill/],
      ];
      for (const [label, over, job, expected] of cases) {
        const { deps, notes } = routineDeps(dir, over);
        const r = await runRoutineTick(job, deps);
        assert.deepEqual([r.ok, r.delivered, expected.test(r.message), notes.length], [false, false, true, 0], label);
      }
      const mirrored = (await loadTranscript(dir, "kou")).map((m) => m.content);
      assert.equal(mirrored.length, cases.length, "every failure reaches the agent's conversation");
      for (const line of mirrored) assert.match(line, /^\[routine:watchdog @ .+?\] Failed: watchdog failed/, line);

      const bubbles: string[] = [], errors: TurnError[] = [];
      const { deps } = routineDeps(dir, {
        execute: async () => { throw new Error("llm error: Cannot connect to API: Connect Timeout Error (timeout: 10000ms)"); },
        notify: createRoutineNotify({ push: { send: async (out) => { bubbles.push(out.text); } }, recordNotice: async () => undefined }),
        reportError: (error) => { errors.push(error); },
      });
      const r = await runRoutineTick(routineRecord(), deps);
      assert.deepEqual([r.ok, r.delivered, bubbles, errors], [false, false, [], []], "nobody was waiting for it");
    }));

  it("wakes the chat's agent once when a script breaks, with or without a model behind it, and never for a model failure", () =>
    withDir("kou-run-broken-script-", async (dir) => {
      const woken: string[] = [];
      let exitCode = 1, available = false, models = 0;
      const { deps } = routineDeps(dir, {
        recoverSessions: true,
        runScript: async () => ({ stdout: "", stderr: "page changed", exitCode }),
        execute: async () => { models += 1; throw new Error("provider down"); },
        wakeAgent: async (sessionId, _text, started) => {
          if (!available) return false;
          started();
          woken.push(sessionId);
          return true;
        },
      });
      const failed = async (): Promise<number> => (await loadTranscript(dir, "kou")).filter((row) => /Failed: .+Script failed/.test(row.content)).length;
      const plain = routineRecord({ name: "plain", script: "check", noAgent: true });
      const hybrid = routineRecord({ name: "hybrid", script: "check" });
      const edited = { ...hybrid, prompt: "Another assignment.", updatedAt: "2026-02-01T00:00:00.000Z" };
      const steps: Array<[string, typeof plain, number, number, number]> = [
        ["the agent's model is down, so the failure only waits in the chat", plain, 0, 1, 0],
        ["the model is back and the script is still broken", plain, 1, 1, 0],
        ["the same breakdown stays in the history", plain, 1, 1, 0],
        ["a script in front of a model wakes the chat and not that model", hybrid, 2, 2, 0],
        ["an edited routine that is still broken is a new breakdown", edited, 3, 3, 0],
      ];
      for (const [label, job, wakes, rows, runs] of steps) {
        assert.equal((await runRoutineTick(job, deps)).ok, false, label);
        assert.deepEqual([woken.length, await failed(), models], [wakes, rows, runs], label);
        available = true;
      }
      exitCode = 0;
      assert.deepEqual([(await runRoutineTick(edited, deps)).ok, woken.length, models], [false, 3, 1], "the model failed, not the script");
      exitCode = 1; await runRoutineTick(edited, deps);
      assert.equal(woken.length, 4, "it had worked again, so this is a new breakdown");
    }));

  it("separates task failures, empty output and script exits without delivering them", () =>
    withDir("kou-run-record-failure-", async (dir) => {
      const { deps, notes } = routineDeps(dir, {
        recoverSessions: true,
        execute: async (job, _message, opts) => {
          if (job.name === "legacy") return " \n";
          if (opts?.session !== undefined) opts.session.report = { status: "failed", summary: "The input was missing.\nCheck the source." };
          return "This text must not be delivered.";
        },
        runScript: undefined,
      });
      const jobs = [
        routineRecord({ name: "marked" }),
        routineRecord({ name: "legacy", prompt: "Use send_message to send the report." }),
        routineRecord({ name: "script", noAgent: true, script: platform("echo source unavailable >&2; exit 7", "[Console]::Error.WriteLine('source unavailable'); exit 7") }),
      ];
      const registry = new RoutineRegistry({ dataDir: dir });
      syncRoutineRegistry(registry, jobs, deps);
      await saveRoutineJobs(dir, jobs);
      const manual = routineTool(dir, { execute: deps.execute, policy: deps.policy, recoverSessions: true });
      const reasons = [
        ["marked", /The input was missing\.\nCheck the source\./, "task"],
        ["legacy", /The routine returned no final response\./, "task"],
        ["script", /Script failed \(exit 7\)[\s\S]+source unavailable/, "runtime"],
      ] as const;
      for (const [name, reason, kind] of reasons) {
        const outcome = await registry.runNow(name);
        assert.deepEqual([outcome.ok, outcome.failureKind, reason.test(outcome.error ?? "")], [false, kind, true], name);
        const [execution] = await readExecutions(dir, 1, name);
        assert.deepEqual([execution?.ok, execution?.failureKind, execution?.error], [false, kind, outcome.error]);
        const manualRun = await runTool(manual, { action: "run", name });
        assert.deepEqual([manualRun["ok"], manualRun["error"]], [false, outcome.error]);
        const { history } = await runTool(routineTool(dir), { action: "get_state", name }) as { history: Array<{ result: string }> };
        assert.equal(history[0]?.result, kind === "task" ? "failed" : "error");
      }
      assert.equal(notes.length, 0, "a failed run is not a message for the person");
    }));
});

describe("the delivery", () => {
  it("delivers to the routine's bound session, mirrors with its prefix, and falls back to the default when that session is gone", () =>
    withDir("kou-run-session-delivery-", async (dir) => {
      const work = createSession(dir, "Trabajo"), defaultId = defaultSessionId(dir);
      const pushSent: Array<{ channel: string; text: string; sessionId?: string; notice?: boolean }> = [];
      const { deps } = routineDeps(dir, {
        notify: createRoutineNotify({ push: { send: async (o) => { pushSent.push(o); } }, recordNotice: async () => undefined }),
      });
      assert.equal((await runRoutineTick(routineRecord({ name: "bound", sessionId: work.id }), deps)).delivered, true);
      assert.deepEqual(pushSent.map((p) => [p.channel, p.text, p.notice, p.sessionId]), [["push", "all good", undefined, work.id]]);
      const boundTranscript = await loadTranscript(dir, work.id);
      assert.match(boundTranscript[0]?.content ?? "", /^\[routine:bound @ .+?\]/);
      assert.equal(boundTranscript.filter((m) => m.content.startsWith("[routine:bound")).length, 1);
      assert.deepEqual(await loadTranscript(dir, defaultId), []);
      deleteSession(dir, work.id);
      assert.equal((await runRoutineTick(routineRecord({ name: "orphan", sessionId: work.id }), deps)).delivered, true);
      assert.equal(pushSent[1]?.sessionId, defaultId);
      assert.match((await loadTranscript(dir, defaultId)).at(-1)?.content ?? "", /^\[routine:orphan @ .+?\] Delivered to user: all good/);
    }));

  it("delivers a widget one-shot as a widget card to its bound session, not as text", () =>
    withDir("kou-run-widget-", async (dir) => {
      const work = createSession(dir, "Trabajo");
      const view = { title: "Resumen", code: '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>', format: "svg" as const };
      const schedule = { kind: "once" as const, runAt: "2020-01-01T00:00:00.000Z" };
      assert.equal((await runTool(routineTool(dir), { action: "create", name: "card", schedule, widget: view, sessionId: work.id }))["ok"], true);
      const texts: string[] = [];
      const views: Array<{ title: string; code: string; format: "html" | "svg"; sessionId?: string }> = [];
      const routine = await setupRoutine(routineSetupDeps(dir, {
        getModelError: () => "No model configured",
        channels: [{ name: "push", send: async (out: { text: string }) => { texts.push(out.text); }, showView: (card: { title: string; code: string; format: "html" | "svg"; sessionId?: string }) => { views.push(card); } }],
      }));
      try {
        await routine.tickOnce(); await routine.tickOnce();
        assert.deepEqual([views, texts, (await loadRoutineJobs(dir)).some((job) => job.name === "card")], [[{ ...view, sessionId: work.id }], [], false]);
        const mirrors = (await loadTranscript(dir, work.id)).filter((m) => m.content.startsWith("[routine:card"));
        assert.deepEqual([mirrors.length, /Delivered to user: Resumen/.test(mirrors[0]!.content)], [1, true]);
      } finally { routine.stop(); }
    }));

  it("records channel and notice errors and surfaces a timeout as the chat's error event, never a second bubble", () =>
    withDir("kou-run-delivery-errors-", async (dir) => {
      const errors: TurnError[] = [];
      const { deps, notes } = routineDeps(dir, {
        notify: createRoutineNotify({ push: { send: async () => { throw new Error("channel down"); } }, recordNotice: async () => undefined }),
      });
      const rejected = await runRoutineTick(routineRecord(), deps);
      assert.deepEqual([rejected.ok, rejected.delivered, /channel down/.test(rejected.message)], [false, false, true]);
      deps.notify = createRoutineNotify({ recordNotice: async () => { throw new Error("SQLite write failed"); } });
      const unrecorded = await runRoutineTick(routineRecord(), deps);
      assert.deepEqual([unrecorded.ok, unrecorded.delivered, /SQLite write failed/.test(unrecorded.message)], [false, false, true]);
      deps.notify = createRoutineNotify({ push: { send: async () => { throw new Error("Connect Timeout Error"); } }, recordNotice: async () => undefined });
      deps.reportError = (error) => { errors.push(error); };
      const timedOut = await runRoutineTick(routineRecord(), deps);
      assert.deepEqual([timedOut.ok, timedOut.delivered, notes.length], [false, false, 0], "no failure text is sent to the chat");
      const [error] = errors;
      assert.deepEqual([errors.length, error?.kind, error?.code, error?.retryable, error?.actions], [1, "error", "timeout", false, ["model"]]);
      assert.equal(error?.message, "watchdog delivery failed: Connect Timeout Error", "the provider's short reason is shown");
      assert.match((await loadTranscript(dir, CHAT_SESSION_ID)).at(-1)?.content ?? "", /^\[routine:watchdog @ .+?\] Failed: watchdog delivery failed: Connect Timeout Error/);
    }));
});

describe("routine approvals and handoff", () => {
  it("publishes a routine browser handoff to its bound chat session, not its ephemeral run id", () =>
    withDir("kou-routine-handoff-", async (dir) => {
      const bound = createSession(dir, "Work");
      await saveRoutineJobs(dir, [routineRecord({ name: "watch", prompt: "Take over the portal.", sessionId: bound.id })]);
      const calls: Array<{ message: string; runKey: string; target?: string }> = [];
      const hub = {
        request: async (message: string, runKey: string, _signal?: AbortSignal, target?: string) => {
          calls.push({ message, runKey, target });
          return { status: "confirmed" };
        },
      } as unknown as BrowserHandoffHub;
      const routine = await setupRoutine(routineSetupDeps(dir, {
        browserHandoff: hub,
        runOnce: (async ({ tools }: { tools: Record<string, unknown> }) => {
          const out = await runTool(tools["browser"], { action: "handoff", message: "Inicia sesión" });
          assert.equal(out["status"], "confirmed");
          assert.equal((await runTool(tools["routine"], { action: "log", name: "watch", status: "success", summary: "Handed off." })).ok, true);
          return { text: SILENT_TOKEN };
        }) as never,
      }));
      try {
        const outcome = await routine.runNow("watch");
        assert.equal(outcome.ok, true, outcome.error);
      } finally { routine.stop(); }
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.message, "Inicia sesión");
      assert.equal(calls[0]?.target, bound.id);
      assert.ok(calls[0]?.runKey.startsWith("routine-") && calls[0]?.runKey !== bound.id, "the page key stays the run id");
    }));

  it("routes a system routine's approval and handoff to the default chat session", () =>
    withDir("kou-routine-system-approval-", async (dir) => {
      const sessionId = defaultSessionId(dir);
      await saveRoutineJobs(dir, [routineRecord({ name: "system-watch", system: true, prompt: "Take over the portal." })]);
      const hubCalls: Array<{ message: string; runKey: string; target?: string }> = [];
      const hub = {
        request: async (message: string, runKey: string, _signal?: AbortSignal, target?: string) => {
          hubCalls.push({ message, runKey, target });
          return { status: "confirmed" };
        },
      } as unknown as BrowserHandoffHub;
      const approvals: Array<{ tool: string; sessionId?: string }> = [];
      const channel = {
        name: "push",
        send: async () => undefined,
        receive: () => undefined,
        requestApproval: async (_user: string, req: { tool: string }, _signal?: AbortSignal, sessionId?: string) => {
          approvals.push({ tool: req.tool, sessionId });
          return "once" as const;
        },
      };
      const routine = await setupRoutine(routineSetupDeps(dir, {
        policy: new Policy({ dataDir: dir, toolRules: { browser: "ask" } }),
        browserHandoff: hub,
        channels: [channel],
        runOnce: (async ({ tools }: { tools: Record<string, unknown> }) => {
          const out = await runTool(tools["browser"], { action: "handoff", message: "Inicia sesión" });
          assert.equal(out["status"], "confirmed");
          assert.equal((await runTool(tools["routine"], { action: "log", name: "system-watch", status: "success", summary: "Handed off." })).ok, true);
          return { text: SILENT_TOKEN };
        }) as never,
      }));
      try {
        const outcome = await routine.runNow("system-watch");
        assert.equal(outcome.ok, true, outcome.error);
      } finally { routine.stop(); }
      assert.deepEqual(approvals, [{ tool: "browser", sessionId }]);
      assert.deepEqual([hubCalls[0]?.message, hubCalls[0]?.target], ["Inicia sesión", sessionId]);
      assert.ok(hubCalls[0]?.runKey.startsWith("routine-") && hubCalls[0]?.runKey !== sessionId);
    }));

  it("routes routine vault fill approval to the bound chat session and runs when approved, or fails unavailable without a channel", async () => {
    await withVaultKey(() => withDir("kou-routine-approval-", async (dir) => {
      const bound = createSession(dir, "Work");
      const credentialId = await seedLogin(dir);
      const run = async (channels: unknown[]) => {
        await saveRoutineJobs(dir, [routineRecord({ name: "watch", prompt: "Fill the login.", sessionId: bound.id })]);
        const requests: Array<{ tool: string; reason: string; sessionId?: string; signal?: AbortSignal }> = [];
        const channel = {
          name: "push",
          send: async () => undefined,
          receive: () => undefined,
          requestApproval: async (_user: string, req: { tool: string; reason: string }, signal?: AbortSignal, sessionId?: string) => {
            requests.push({ tool: req.tool, reason: req.reason, sessionId, signal });
            return "once" as const;
          },
        };
        let filled: Record<string, unknown> | undefined;
        let failure: unknown;
        const routine = await setupRoutine(routineSetupDeps(dir, {
          browser: fakeSession("https://google.com", LOGIN_FIELDS),
          channels: channels.length > 0 ? [channel] : [],
          runOnce: (async ({ tools }: { tools: Record<string, unknown> }) => {
            try {
              filled = await runTool(tools["vault"], { action: "fill", credentialId });
            } catch (err) {
              failure = err;
            }
            assert.equal((await runTool(tools["routine"], { action: "log", name: "watch", status: "success", summary: "Checked." })).ok, true);
            return { text: SILENT_TOKEN };
          }) as never,
        }));
        try {
          const outcome = await routine.runNow("watch");
          assert.equal(outcome.ok, true, outcome.error);
        } finally { routine.stop(); }
        return { filled, failure, requests };
      };

      const approved = await run(["channel"]);
      assert.deepEqual([approved.filled?.["status"], approved.filled?.["filled"]], ["filled", ["identifier", "password"]]);
      assert.deepEqual(
        [approved.requests.length, approved.requests[0]?.tool, approved.requests[0]?.sessionId, approved.requests[0]?.reason],
        [1, "vault", bound.id, "filling a saved credential requires manual approval"],
      );
      assert.ok(approved.requests[0]?.signal !== undefined, "the channel receives the run signal");
      const unavailable = await run([]);
      assert.match(String((unavailable.failure as Error | undefined)?.message), /No approver was available/);
    }));
  });
});

describe("the cut", () => {
  it("kills the script process and fails the run with its reason", () =>
    withDir("kou-run-cut-", async (dir) => {
      const script = platform("echo $$ > script.pid; sleep 30", "$PID | Out-File -Encoding ascii script.pid; Start-Sleep -Seconds 30");
      const { deps } = routineDeps(dir, { runScript: undefined });
      const pidFile = join(dir, "script.pid");
      const ac = new AbortController();
      const running = runRoutineTick(routineRecord({ script }), deps, { signal: ac.signal });
      await until(() => existsSync(pidFile), 5000);
      const started = Date.now();
      ac.abort();
      const r = await running;
      assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms to return after the cut`);
      assert.deepEqual([r.ok, /\(script\)/.test(r.message)], [false, true]);
      const pid = Number((await readFile(pidFile, "utf-8")).trim());
      assert.equal(await isGone(pid, "script.pid", 10_000, "routine-script"), true, `script process ${pid} survived the cut`);
    }));
});
