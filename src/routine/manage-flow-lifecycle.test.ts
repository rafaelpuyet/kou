// Managing routines by flow: live plan changes, maintenance, the clock, identity,
// the workplace, denied tools and scripts, chat sessions, Dreaming and profiles.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ROUTINE_PROMPT, ROUTINE_SCHEDULE, routineDeps, routineRecord, routineSetupDeps, routineTool, runTool, withDir, writeJobs } from "../testing/toolkit.js";
import { ensureInternalRoutineJobs, loadRoutineJobs, saveRoutineJobs, seedDefaultRoutineJobs } from "./store.js";
import { nextRunAt, previousRunAt, RoutineRegistry } from "./registry.js";
import { runRoutineTick, type RoutineRunnerDeps } from "./runner.js";
import { acquireTickLock } from "./lock.js";
import { appendExecution, readExecutions } from "./executions.js";
import { matchesRoutine, parseRoutine } from "./routine-expr.js";
import { endManualRoutine, startManualRoutine } from "./sessions.js";
import { Policy } from "../tools/policy.js";
import { routineAgenda, setupRoutine, withoutRoutineTools } from "../app/routine/routine.js";
import { createTodoTool } from "../tools/todo/todo.js";
import { SILENT_TOKEN } from "../tools/send-message.js";
import { loadState } from "./state.js";
import { withRunScope } from "../tools/run-scope.js";
import { createSession, defaultSessionId } from "../session/index.js";
import { dreamingDate } from "../memory/dreaming.js";

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("the clock", () => {
  it("waits for a manual execution before running a due one-shot", () =>
    withDir("kou-manage-manual-", async (dir) => {
      const reg = new RoutineRegistry({ dataDir: dir, tickMs: 60_000 });
      let runs = 0;
      reg.register("once", { kind: "once", runAt: new Date(Date.now() - 1000).toISOString() }, () => { runs++; });
      assert.equal(startManualRoutine(dir, "once"), true);
      reg.start();
      try {
        await reg.tickOnce();
        assert.deepEqual([(await reg.runNow("once")).skipped, runs], [true, 0]);
      } finally { endManualRoutine(dir, "once"); }
      await reg.tickOnce();
      reg.stop();
      assert.equal(runs, 1);
    }));

  it("computes the next and previous wake for every clock shape, matches crons and rejects malformed ones", () => {
    const from = new Date(2026, 0, 5, 10, 7, 30); // Monday
    const cases: Array<[string, Parameters<typeof nextRunAt>[0], number[]]> = [
      ["hourly", { kind: "hourly", minute: 15 }, [0, 5, 10, 15]],
      ["daily", { kind: "daily", hour: 2, minute: 30 }, [0, 6, 2, 30]],
      ["weekly", { kind: "weekly", dayOfWeek: 1, hour: 9, minute: 0 }, [0, 12, 9, 0]],
      ["cron", { kind: "cron", expr: "*/15 * * * *" }, [0, 5, 10, 15]],
    ];
    for (const [label, schedule, expected] of cases) {
      const next = nextRunAt(schedule, from);
      assert.ok(next, label);
      assert.deepEqual([next.getMonth(), next.getDate(), next.getHours(), next.getMinutes(), next.getSeconds(), next.getMilliseconds()], [...expected, 0, 0], label);
    }
    const once = new Date(2026, 5, 1, 9, 0, 0);
    assert.deepEqual([
      nextRunAt({ kind: "interval", ms: 60_000 }, from)!.getTime(),
      nextRunAt({ kind: "events" }, from),
      nextRunAt({ kind: "once", runAt: once.toISOString() }, from)!.getTime(),
    ], [from.getTime() + 60_000, undefined, once.getTime()]);
    assert.throws(() => nextRunAt({ kind: "once", runAt: "not-a-date" }), /ISO timestamp/);
    const prev = (schedule: Parameters<typeof previousRunAt>[0], at: Date) => previousRunAt(schedule, at)?.getTime();
    assert.deepEqual([
      prev({ kind: "hourly", minute: 15 }, new Date(2026, 0, 5, 10, 7, 30)), prev({ kind: "daily", hour: 2, minute: 30 }, new Date(2026, 0, 5, 1, 0, 0)),
      prev({ kind: "weekly", dayOfWeek: 1, hour: 9, minute: 0 }, new Date(2026, 0, 5, 8, 0, 0)), prev({ kind: "cron", expr: "*/15 * * * *" }, new Date(2026, 0, 5, 10, 7, 30)),
      prev({ kind: "interval", ms: 60_000 }, from), prev({ kind: "events" }, from),
    ], [new Date(2026, 0, 5, 9, 15).getTime(), new Date(2026, 0, 4, 2, 30).getTime(), new Date(2025, 11, 29, 9, 0).getTime(), new Date(2026, 0, 5, 10, 0).getTime(), undefined, undefined]);
    const daily = parseRoutine("30 2 * * *");
    assert.deepEqual([matchesRoutine(daily, new Date(2026, 0, 5, 2, 30)), matchesRoutine(daily, new Date(2026, 0, 5, 2, 31))], [true, false]);
    assert.deepEqual([9, 13, 14].map((day) => matchesRoutine(parseRoutine("0 0 13 * 5"), new Date(2026, 0, day))), [true, true, false], "any Friday OR the 13th");
    assert.throws(() => parseRoutine("bad"), /5 fields/);
  });

  it("returns to its clock time the day after a daylight-saving gap", () => {
    const zone = process.env["TZ"];
    process.env["TZ"] = "Europe/Madrid";
    try {
      const daily = { kind: "daily", hour: 2, minute: 30 } as const;
      assert.equal(nextRunAt(daily, nextRunAt(daily, new Date(2026, 2, 28, 12)))!.getTime(), new Date(2026, 2, 30, 2, 30).getTime());
    } finally { if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone; }
  });

  it("starts Dreaming only after a successful close, without waiting for unrelated runs", async () => {
    const reg = new RoutineRegistry(), trace: string[] = [];
    let fail = true;
    const clock = { kind: "interval", ms: 1 } as const;
    reg.register("dreaming", clock, () => { trace.push("dream"); }, { after: "journal-close" });
    reg.register("journal-close", clock, () => { if (fail) throw new Error("unfinished"); trace.push("closed"); });
    reg.register("unrelated", clock, async () => { if (!fail) { await pause(5); trace.push("other"); } });
    reg.start();
    try {
      await pause(5); await reg.tickOnce();
      fail = false;
      await pause(5); await reg.tickOnce();
      assert.deepEqual(trace, ["closed", "dream", "other"]);
    } finally { reg.stop(); }
  });

  it("runs an interval on every tick, catches up missed runs once, and skips the lock holder", () =>
    withDir("kou-manage-repeat-", async (dir) => {
      const reg = new RoutineRegistry({ dataDir: dir, tickMs: 60_000 });
      let runs = 0;
      reg.register("t", { kind: "interval", ms: 1 }, () => { runs++; });
      reg.start();
      await pause(5); await reg.tickOnce();
      await pause(5); await reg.tickOnce();
      reg.stop();
      assert.equal(runs, 2);
      assert.deepEqual((await readExecutions(dir, 10)).map((e) => [e.job, e.ok]), [["t", true], ["t", true]]);
      const held = await acquireTickLock(dir, 60_000);
      assert.ok(held);
      assert.equal(await acquireTickLock(dir, 60_000), null);
      const locked = new RoutineRegistry({ dataDir: dir, tickMs: 20, lockStaleMs: 60_000 });
      let lockedRuns = 0;
      locked.register("t", { kind: "interval", ms: 1 }, () => { lockedRuns++; });
      locked.start();
      await pause(10); await locked.tickOnce();
      locked.stop();
      assert.equal(lockedRuns, 0);
      await held();
    }));

  it("runs an overdue one-shot once and catches up a missed recurring run at its occurrence", () =>
    withDir("kou-manage-overdue-", async (dir) => {
      const reg = new RoutineRegistry({ dataDir: dir, tickMs: 60_000 });
      const runs: string[] = [];
      const missed = new Date(Date.now() - 3 * 3_600_000);
      const daily = { kind: "daily", hour: missed.getHours(), minute: missed.getMinutes() } as const;
      // The last real run was the previous day; a legacy late-skip record is not a run.
      const dayAgo = new Date(missed.getTime() - 86_400_000).toISOString();
      await appendExecution(dir, { job: "daily", startedAt: dayAgo, endedAt: dayAgo, ok: true });
      const lateSkip = new Date(missed.getTime() + 30_000).toISOString();
      await appendExecution(dir, { job: "daily", startedAt: lateSkip, endedAt: lateSkip, ok: false, skipReason: "late by 30s; the next run was scheduled" });
      reg.register("once", { kind: "once", runAt: new Date(Date.now() - 86_400_000).toISOString() }, () => { runs.push("once"); });
      const seenAt: Array<Date | undefined> = [];
      reg.register("daily", daily, (_signal, scheduledAt) => { runs.push("daily"); seenAt.push(scheduledAt); }, { since: new Date(missed.getTime() - 60_000).toISOString() });
      const due = previousRunAt(daily, new Date())!;
      reg.start();
      await pause(10); await reg.tickOnce();
      await pause(10); await reg.tickOnce();
      reg.stop();
      assert.deepEqual(runs, ["once", "daily"]);
      assert.equal(seenAt[0]?.getTime(), due.getTime(), "the run receives the occurrence it is catching up");
      assert.equal(reg.listStatus().some((job) => job.name === "once"), false);
      const executions = await readExecutions(dir, 10);
      assert.deepEqual(executions.filter((entry) => entry.job === "once").map((entry) => entry.job), ["once"]);
      assert.deepEqual(executions.filter((entry) => entry.job === "daily" && entry.skipReason === undefined).map((entry) => entry.ok), [true, true]);
    }));

  it("does not catch up an occurrence that already ran, one before the routine existed, or an overdue interval twice", () =>
    withDir("kou-manage-catchup-skip-", async (dir) => {
      const now = new Date(), missed = new Date(Date.now() - 3 * 3_600_000);
      const schedule = { kind: "daily", hour: missed.getHours(), minute: missed.getMinutes() } as const;
      const latest = previousRunAt(schedule, now)!;
      const ran = new Date(latest.getTime() + 60_000).toISOString();
      await appendExecution(dir, { job: "ran", startedAt: ran, endedAt: ran, ok: true });
      const reg = new RoutineRegistry({ dataDir: dir, tickMs: 60_000 }), runs: string[] = [];
      const since = new Date(latest.getTime() - 60_000).toISOString();
      reg.register("ran", schedule, () => { runs.push("ran"); }, { since });
      reg.register("fresh", schedule, () => { runs.push("fresh"); }, { since: now.toISOString() });
      reg.start();
      await reg.tickOnce();
      reg.stop();
      assert.deepEqual(runs, []);
      assert.ok(new Date(reg.listStatus().find((job) => job.name === "ran")?.nextRunAt ?? 0).getTime() > now.getTime());
      const last = new Date(Date.now() - 2 * 3_600_000).toISOString();
      await appendExecution(dir, { job: "hourly-ish", startedAt: last, endedAt: last, ok: true });
      const interval = new RoutineRegistry({ dataDir: dir, tickMs: 60_000 });
      let intervalRuns = 0;
      interval.register("hourly-ish", { kind: "interval", ms: 3_600_000 }, () => { intervalRuns += 1; }, { since: new Date(Date.now() - 86_400_000).toISOString() });
      interval.start();
      await interval.tickOnce(); await interval.tickOnce();
      interval.stop();
      assert.equal(intervalRuns, 1);
      assert.ok(new Date(interval.listStatus()[0]?.nextRunAt ?? 0).getTime() > Date.now());
    }));
});

describe("run identity", () => {
  it("keeps the registered name across runs", () =>
    withDir("kou-manage-identity-", async (dir) => {
      const seen: Array<{ name?: string }> = [];
      const tool = routineTool(dir, { execute: async (job: { name?: string }) => { seen.push(job); return "done"; } });
      await runTool(tool, { action: "create", name: "prueba-node", schedule: ROUTINE_SCHEDULE, prompt: ROUTINE_PROMPT, sessionId: defaultSessionId(dir) });
      const first = await runTool(tool, { action: "run", name: "prueba-node" });
      assert.deepEqual([first["ok"], /primary-x/.test(String(first["message"]))], [true, true]);
      await runTool(tool, { action: "run", name: "prueba-node" });
      assert.deepEqual(seen.map((j) => j.name), ["prueba-node", "prueba-node"]);
    }));
});

describe("the workplace", () => {
  it("has no workdir concept: legacy records load without it and scripts run in the cwd seam", () =>
    withDir("kou-manage-workdir-", async (dir) => {
      const root = join(dir, "work");
      await mkdir(root, { recursive: true });
      const tool = routineTool(dir, { workdirRoot: root });
      const created = await runTool(tool, { action: "create", name: "live-check", schedule: ROUTINE_SCHEDULE, prompt: ROUTINE_PROMPT, workdir: "routines/live-check", sessionId: defaultSessionId(dir) });
      assert.equal(created["ok"], true);
      assert.equal("workdir" in (created["job"] as Record<string, unknown>), false, "create ignores the removed workdir field");
      // An old persisted job with a workdir, even outside any root, still loads and runs.
      await writeJobs(dir, [{ name: "legacy", prompt: ROUTINE_PROMPT, schedule: ROUTINE_SCHEDULE, paused: false, createdAt: "t", updatedAt: "t", workdir: "../outside", script: "echo legacy" }]);
      const [legacy] = await loadRoutineJobs(dir);
      assert.deepEqual([legacy?.name, "workdir" in (legacy ?? {})], ["legacy", false]);
      const listed = await runTool(tool, { action: "list" });
      const listedJob = (listed["jobs"] as Array<Record<string, unknown>>).find((job) => job["name"] === "legacy");
      assert.equal(listedJob !== undefined && "workdir" in listedJob, false);
      let seenCwd = "";
      const { deps } = routineDeps(dir, { workdirRoot: root, runScript: async (_script, opts) => { seenCwd = opts.cwd; return { stdout: "ready", stderr: "", exitCode: 0 }; } });
      assert.equal((await runRoutineTick({ ...legacy!, script: "echo ready" }, deps)).ok, true);
      assert.equal(seenCwd, root);
    }));
});

describe("what the run is denied", () => {
  it("leaves questions and direct delivery out of the run toolset and denies scripts by policy", () =>
    withDir("kou-manage-policy-", async (dir) => {
      assert.deepEqual(Object.keys(withoutRoutineTools({ clarify: "ask", send_message: "tell", read: "look", manual_write: "edit" })), ["read", "manual_write"]);
      const denied = new Policy({ dataDir: dir, execDeny: ["node*"] }), asking = new Policy({ dataDir: dir, execAsk: ["echo*"] });
      const cases: Array<[string, Policy | undefined, string, boolean, RegExp]> = [
        ["write", denied, "node --version", false, /policy deny \(bash\)/],
        ["ask", asking, "echo hi", false, /requires approval/],
        ["read", denied, "cat prices.txt", true, /PRICE=42/],
        ["none", undefined, "echo hi", false, /no permission policy/],
      ];
      for (const [label, policy, script, shouldRun, expected] of cases) {
        let ran = false;
        const over: Partial<RoutineRunnerDeps> = { runScript: async () => { ran = true; return { stdout: "PRICE=42", stderr: "", exitCode: 0 }; }, policy };
        const { deps, notes, prompts } = routineDeps(dir, over);
        const r = await runRoutineTick(routineRecord({ script }), deps);
        assert.equal(ran, shouldRun, label);
        if (shouldRun) assert.deepEqual([r.ok, expected.test(prompts[0] ?? "")], [true, true], label);
        else assert.deepEqual([r.ok, expected.test(r.message), notes.length], [false, true, 0], `${label}: the refusal stays in the run log`);
      }
    }));
});

describe("chat sessions", () => {
  it("requires a session id on create and lets a routine move by session id", () =>
    withDir("kou-manage-session-bind-", async (dir) => {
      const tool = routineTool(dir), defaultId = defaultSessionId(dir);
      const work = createSession(dir, "Trabajo"), home = createSession(dir, "Casa");
      const create = (extra: Record<string, unknown>) => runTool(tool, { action: "create", name: "scoped", schedule: ROUTINE_SCHEDULE, prompt: ROUTINE_PROMPT, ...extra });
      const missing = await create({});
      assert.deepEqual([missing["ok"], missing["error"]], [false, "missing sessionId: pass a chat session id from sessions"]);
      await withRunScope({ sendRef: { used: false, silent: false }, chatSessionId: work.id }, async () => {
        assert.equal((await create({}))["ok"], false, "the current session is not bound implicitly");
        assert.equal((await create({ sessionId: work.id }))["ok"], true);
      });
      assert.equal((await loadRoutineJobs(dir)).find((job) => job.name === "scoped")?.sessionId, work.id);
      const byName = await create({ name: "by-name", sessionId: "Casa" });
      assert.deepEqual([byName["ok"], byName["error"]], [false, "unknown session id: Casa"]);
      const unknown = await create({ name: "nowhere", sessionId: "missing" });
      assert.deepEqual([unknown["ok"], unknown["error"]], [false, "unknown session id: missing"]);
      assert.equal((await create({ name: "plain", sessionId: defaultId }))["ok"], true);
      for (const target of [home.id, work.id]) {
        assert.equal((await runTool(tool, { action: "edit", name: "scoped", sessionId: target }))["ok"], true);
        assert.equal((await loadRoutineJobs(dir)).find((job) => job.name === "scoped")?.sessionId, target);
      }
      await ensureInternalRoutineJobs(dir);
      const listed = await runTool(tool, { action: "list" });
      const jobs = listed["jobs"] as Array<{ name: string; sessionId?: string; session?: { id: string; name: string } }>;
      const scoped = jobs.find((job) => job.name === "scoped"), system = jobs.find((job) => job.name === "journal-close");
      assert.deepEqual([scoped?.sessionId, scoped?.session, system?.sessionId, system?.session], [work.id, { id: work.id, name: "Trabajo" }, undefined, undefined]);
      assert.deepEqual((listed["sessions"] as Array<{ name: string }>).map((session) => session.name), ["Kou", "Trabajo", "Casa"]);
    }));

  it("validates a prepared widget one-shot, keeps it through the store, and previews it without sending", () =>
    withDir("kou-manage-view-", async (dir) => {
      const tool = routineTool(dir);
      const schedule = { kind: "once", runAt: "2099-01-01T00:00:00.000Z" };
      const view = { title: "Agenda", code: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>', format: "svg" };
      const sessionId = defaultSessionId(dir);
      assert.equal((await runTool(tool, { action: "create", name: "card", schedule, widget: view, sessionId }))["ok"], true);
      assert.deepEqual((await loadRoutineJobs(dir)).find((job) => job.name === "card")?.view, view);
      const preview = await runTool(tool, { action: "run", name: "card" });
      assert.deepEqual([preview["ok"], preview["output"], preview["message"], preview["widget"]], [true, "Agenda", "scheduled widget preview", view]);
      for (const [name, extra] of [
        ["both", { message: "hi", widget: view }], ["with-prompt", { prompt: ROUTINE_PROMPT, widget: view }],
        ["recurring", { schedule: ROUTINE_SCHEDULE, widget: view }], ["unsafe", { widget: { ...view, code: '<img src="file:///C:/Users/example/photo.png">' } }],
      ] as const) {
        assert.equal((await runTool(tool, { action: "create", name, schedule, sessionId, ...extra }))["ok"], false, name);
      }
      const drawn = await runTool(routineTool(dir, { drawWidget: async (_title: string, brief: string) => `<div>${brief}</div>` }), { action: "create", name: "brief", schedule, widget: { title: "Agenda", brief: "Two events" }, sessionId });
      assert.equal(drawn["ok"], true);
      assert.deepEqual((await loadRoutineJobs(dir)).find((job) => job.name === "brief")?.view, { title: "Agenda", code: "<!--own-card--><div>Two events</div>", format: "html" });
      assert.equal((await runTool(tool, { action: "edit", name: "card", widget: { title: "Agenda", brief: "x" } }))["ok"], false, "nothing changes when it cannot be drawn");
      const replacement = { title: "Agenda 2", code: "<div>ok</div>", format: "html" };
      assert.equal((await runTool(tool, { action: "edit", name: "card", widget: replacement }))["ok"], true);
      assert.deepEqual((await loadRoutineJobs(dir)).find((job) => job.name === "card")?.view, replacement);
    }));
});

describe("what Dreaming may manage", () => {
  const scope = { sendRef: { used: false, silent: false }, routineName: "dreaming", nonInteractive: true };
  const HOURLY = { kind: "interval" as const, ms: 3_600_000 };

  it("manages routines like any routine, including short schedules and intakes, and keeps system routines protected", () =>
    withDir("kou-dreaming-manage-", async (dir) => {
      await seedDefaultRoutineJobs(dir);
      const tool = routineTool(dir), sessionId = defaultSessionId(dir);
      await withRunScope(scope, async () => {
        const notice = "dreaming-morning-11-12-2026", schedule = { kind: "once", runAt: new Date(Date.now() + 60_000).toISOString() };
        await runTool(tool, { action: "create", name: notice, schedule, message: "Good morning.", sessionId });
        const agenda = await routineAgenda(dir, new RoutineRegistry());
        assert.deepEqual([agenda.find((r) => r.id === notice)?.name, agenda.find((r) => r.id === notice)?.sessionId], ["Morning briefing", sessionId]);
        assert.ok(agenda.some((r) => r.system) && agenda.every((r) => !r.system || r.sessionId === undefined));
        assert.equal((await runTool(tool, { action: "create", name: "water-plants", schedule: HOURLY, prompt: "Water the balcony plants.", sessionId }))["ok"], true);
        const stored = (await loadRoutineJobs(dir)).find((job) => job.name === "water-plants")!;
        assert.deepEqual([stored.schedule, stored.prompt], [HOURLY, "Water the balcony plants."]);
        for (const [name, schedule] of [
          ["too-often", { kind: "interval", ms: 60_000 }],
          ["too-often-cron", { kind: "cron", expr: "*/30 * * * *" }],
          ["hourly-cron", { kind: "cron", expr: "0 * * * *" }],
        ] as const) assert.equal((await runTool(tool, { action: "create", name, schedule, prompt: ROUTINE_PROMPT, sessionId }))["ok"], true, name);
        const intake = { scriptPath: "collect.mjs", intervalMs: 60_000, prompt: "Classify the inbox." };
        assert.equal((await runTool(tool, { action: "create", name: "with-intake", prompt: ROUTINE_PROMPT, notifications: intake, sessionId }))["ok"], true);
        assert.equal((await loadRoutineJobs(dir)).find((job) => job.name === "with-intake")?.schedule.kind, "events");
        assert.equal((await runTool(tool, { action: "edit", name: "water-plants", prompt: "Water the balcony plants on hot days." }))["ok"], true);
        const edited = (await loadRoutineJobs(dir)).find((job) => job.name === "water-plants")!;
        assert.deepEqual([edited.prompt, edited.schedule], ["Water the balcony plants on hot days.", HOURLY]);
        for (const name of ["dreaming", "journal-close"]) {
          assert.match(String((await runTool(tool, { action: "delete", name }))["error"]), /system routine and cannot be deleted/, name);
          assert.equal((await runTool(tool, { action: "edit", name, prompt: "Hijack the behavior now." }))["ok"], false, name);
        }
        assert.equal((await runTool(tool, { action: "delete", name: "water-plants" }))["deleted"], "water-plants");
        assert.equal((await loadRoutineJobs(dir)).some((job) => job.name === "water-plants"), false);
      });
    }));

  it("updates and closes a pending todo in a Dreaming run without special state logging", () =>
    withDir("kou-dreaming-todo-", async (dir) => {
      await saveRoutineJobs(dir, [routineRecord({ name: "dreaming", system: true })]);
      const chatTodo = createTodoTool({ dataDir: dir });
      const created = await runTool(chatTodo, { action: "add", title: "Renew the domain" });
      let closed: Record<string, unknown> = {};
      const routine = await setupRoutine(routineSetupDeps(dir, {
        startCall: async () => ({ answered: false }),
        runOnce: (async (opts: { system?: string; messages: Array<{ content: unknown }>; tools: Record<string, unknown> }) => {
          assert.match(String(opts.messages[0]?.content), /Name: "dreaming"/);
          assert.ok(opts.tools["call"]);
          const todo = opts.tools["todo"];
          const first = (await runTool(todo, { action: "get", id: created["created"] }))["item"] as { id: string; updatedAt: string };
          assert.equal((await runTool(todo, { action: "update", id: first.id, content: "Renewed until next year.", expectedUpdatedAt: first.updatedAt }))["ok"], true);
          const latest = (await runTool(todo, { action: "get", id: first.id }))["item"] as { updatedAt: string };
          assert.ok((await runTool(todo, { action: "delete", id: first.id, expectedUpdatedAt: first.updatedAt, resolution: "Outdated." }))["error"]);
          assert.doesNotMatch(JSON.stringify(await loadState(dir, "dreaming")), /Closed todo/);
          closed = await runTool(todo, { action: "delete", id: first.id, expectedUpdatedAt: latest.updatedAt, resolution: "Verified and closed." });
          assert.equal((await runTool(opts.tools["routine"], { action: "log", name: "dreaming", status: "success", summary: "Nightly review complete." })).ok, true);
          await appendFile(join(dir, "dreaming", dreamingDate(), "log.md"), "Reviewed open work.\n", "utf-8");
          return { text: SILENT_TOKEN };
        }) as never,
      }));
      try {
        const outcome = await routine.runNow("dreaming");
        assert.equal(outcome.ok, true, outcome.error ?? outcome.skipReason);
      } finally { routine.stop(); }
      assert.equal(closed["deleted"], created["created"]);
      assert.equal((await runTool(chatTodo, { action: "list" }))["total"], 0);
      assert.doesNotMatch(JSON.stringify(await loadState(dir, "dreaming")), /Closed todo/);
      assert.match(await readFile(join(dir, "dreaming", dreamingDate(), "log.md"), "utf-8"), /## closed \d\d:\d\d/);
    }));
});

describe("routine model profiles", () => {
  it("assigns, changes and clears a routine's model profile by name", () =>
    withDir("kou-manage-profile-", async (dir) => {
      const tool = routineTool(dir, { profileNames: ["deep", "flash"] });
      assert.equal((await runTool(tool, { action: "create", name: "profiled", schedule: ROUTINE_SCHEDULE, prompt: ROUTINE_PROMPT, sessionId: defaultSessionId(dir), profile: "flash" }))["ok"], true);
      assert.equal((await loadRoutineJobs(dir))[0]?.profile, "flash");
      const listed = await runTool(tool, { action: "list" });
      assert.deepEqual([listed["profiles"], (listed["jobs"] as Array<{ profile?: string }>)[0]?.profile], [["deep", "flash"], "flash"]);
      const unknown = await runTool(tool, { action: "create", name: "bad", schedule: ROUTINE_SCHEDULE, prompt: ROUTINE_PROMPT, sessionId: defaultSessionId(dir), profile: "turbo" });
      assert.match(String(unknown["error"]), /unknown model profile "turbo".*deep, flash/);
      assert.equal((await runTool(tool, { action: "edit", name: "profiled", profile: "deep" }))["ok"], true);
      assert.equal((await loadRoutineJobs(dir))[0]?.profile, "deep");
      assert.equal((await runTool(tool, { action: "edit", name: "profiled", profile: "turbo" }))["ok"], false);
      assert.equal((await loadRoutineJobs(dir))[0]?.profile, "deep");
      assert.equal((await runTool(tool, { action: "edit", name: "profiled", profile: null }))["ok"], true);
      assert.equal((await loadRoutineJobs(dir))[0]?.profile, undefined);
    }));

  it("runs a profiled routine with its profile's model and reports the profile's model errors", () =>
    withDir("kou-manage-profile-run-", async (dir) => {
      const tool = routineTool(dir, {
        profileNames: ["deep", "broken"],
        getModelError: (profile?: string) => profile === "broken" ? "profile model unavailable" : undefined,
        modelNameFor: (profile?: string) => profile === "deep" ? "deep-model" : "primary-x",
        execute: async () => "done",
      });
      await runTool(tool, { action: "create", name: "deep-job", schedule: ROUTINE_SCHEDULE, prompt: ROUTINE_PROMPT, sessionId: defaultSessionId(dir), profile: "deep" });
      const ran = await runTool(tool, { action: "run", name: "deep-job" });
      assert.deepEqual([ran["ok"], ran["message"]], [true, "executed with model: deep-model"]);
      await runTool(tool, { action: "create", name: "broken-job", schedule: ROUTINE_SCHEDULE, prompt: ROUTINE_PROMPT, sessionId: defaultSessionId(dir), profile: "broken" });
      const skipped = await runTool(tool, { action: "run", name: "broken-job" });
      assert.deepEqual([skipped["skipped"], /profile model unavailable/.test(String(skipped["skipReason"]))], [true, true]);
    }));
});
