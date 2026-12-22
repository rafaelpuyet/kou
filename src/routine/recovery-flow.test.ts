import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { createNativeRoutines, journalSchedule } from "../app/routine/routine-jobs.js";
import { journalPathFor, localDate } from "../memory/journal.js";
import { appendMessages, createSession, defaultSessionId, setSessionProfile } from "../session/index.js";
import { withDb } from "../storage/database.js";
import { activeRoutineSession, saveRoutineSession } from "./sessions.js";
import { routineJobFn, runRoutineTick, syncRoutineRegistry } from "./runner.js";
import { ProfileHealth } from "../app/models/profile-health.js";
import { setupRoutine } from "../app/routine/routine.js";
import { routineDeps, routineRecord, routineSetupDeps, withDir } from "../testing/toolkit.js";
import { appendExecution, readExecutions } from "./executions.js";
import { RoutineRegistry } from "./registry.js";
import { defaultRoutineRecords } from "./defaults.js";
import { ensureInternalRoutineJobs, loadRoutineJobs, saveRoutineJobs } from "./store.js";

it("imports legacy results once and pages past the former 50 run limit", () =>
  withDir("execution-pages-", async dataDir => {
    const dir = join(dataDir, "cron", "executions");
    await mkdir(dir, {recursive:true});
    const row = {job:"hourly", ok:true, startedAt:"2026-01-01T00:00:00.000Z", endedAt:"2026-01-01T00:01:00.000Z"};
    await writeFile(join(dir, "hourly.jsonl"), JSON.stringify(row) + "\n{");
    for (let i = 1; i <= 50; i++) await appendExecution(dataDir, {...row, sessionId:"work", summary:String(i)});
    assert.deepEqual(await readExecutions(dataDir,50,row.job,50),[row]);
    assert.equal((await readExecutions(dataDir,1,row.job))[0]?.sessionId,"work");
    assert.equal((await readExecutions(dataDir,100)).length,51);
  }));

it("keeps the collector deadline across restarts and catches up only once", () =>
  withDir("collector-clock-", async dataDir => {
    const calls:number[] = [];
    const start = () => {
      const registry = new RoutineRegistry({collectorDir:dataDir});
      registry.register("inbox",{kind:"interval",ms:3_600_000},(_signal,scheduled) => { calls.push(scheduled!.getTime()); });
      registry.start();
      return registry;
    };
    const first = start();
    const due = first.listStatus()[0]!.nextRunAt;
    first.stop();
    const second = start();
    assert.equal(second.listStatus()[0]?.nextRunAt,due);
    second.stop();
    const late = Date.now()-7_201_000;
    withDb(dataDir,db => db.prepare("UPDATE collector_deadlines SET due=?").run(late));
    const last = start();
    try {
      await last.tickOnce();
      await last.tickOnce();
      assert.deepEqual(calls,[late+7_200_000]);
      assert.equal(Date.parse(last.listStatus()[0]!.nextRunAt!),late+10_800_000);
    } finally { last.stop(); }
  }));

it("recovers missed journal dates without asking the model about offline days", () =>
  withDir("journal-days-", async dataDir => {
    const dates = [1,2,3,4].map(n => new Date(2026,0,n));
    const first = dates[0]!;
    const scheduled = new Date(2026,0,4,3,50);
    const session = defaultSessionId(dataDir);
    await appendMessages(dataDir,session,[{role:"user",content:"progress",at:new Date(2026,0,1,8).toISOString()}]);
    withDb(dataDir,db => db.prepare("INSERT INTO journal_progress(id,next_day) VALUES(1,?)").run(first.getTime()));
    withDb(dataDir, db => db.prepare("INSERT INTO server_days(day) VALUES(?)").run(first.getTime()));
    let down = true;
    const ready = journalSchedule(dataDir,() => down);
    const calls: string[] = [];
    const close = createNativeRoutines({dataDir,routineMemoryOpts:{},enqueueJournal:async (_messages,date,timing) => {
      calls.push(date!);
      assert.match(timing!,/2026-01-02 03:50; started at/);
      return down ? undefined : "published";
    }})["journal-close"]!;
    const attempt = async () => close(new AbortController().signal, scheduled);
    for (let i=0;i<3;i++) await assert.rejects(attempt,/Journal close failed/);
    const later = new Date(Date.now()+600_000);
    assert.equal(ready(scheduled,later),false);
    down=false;
    assert.equal(ready(scheduled,later),true);
    await attempt();
    await attempt();
    assert.equal(ready(scheduled,later),false);
    assert.deepEqual(calls,Array(4).fill(localDate(first)));
    for (const date of dates.slice(1,3)) assert.match(await readFile(journalPathFor(dataDir,localDate(date)),"utf8"),/offline/);
  }));

it("reactivates both mandatory routines and preserves user pauses", () =>
  withDir("mandatory-jobs-", async dir => {
    const jobs = defaultRoutineRecords().map(job => ({...job,paused:true}));
    await saveRoutineJobs(dir,[...jobs,{...jobs[0]!,system:false,internal:false,name:"user-job",prompt:"Custom reminder"}]);
    await ensureInternalRoutineJobs(dir);
    const restored = await loadRoutineJobs(dir);
    assert.deepEqual(restored.filter(job => job.system).map(job => job.paused),[false,false]);
    assert.equal(restored.find(job => job.name==="user-job")?.paused,true);
    assert.deepEqual(await ensureInternalRoutineJobs(dir),[]);
  }));

it("restores a one-shot history write without delivering it again", () =>
  withDir("once-history-", async dir => {
    const job = routineRecord({ name: "reminder", prompt: undefined, message: "Hello", schedule: { kind: "once", runAt: "2099-01-01T12:00:00Z" } });
    await saveRoutineJobs(dir, [job]);
    const deliveries: string[] = [];
    const start = () => setupRoutine(routineSetupDeps(dir, {
      channels: [{ name: "push", receive: () => undefined, send: async ({ text }: { text: string }) => { deliveries.push(text); } }],
    }));
    withDb(dir, db => db.exec(`CREATE TRIGGER no_history BEFORE INSERT ON routine_executions
      WHEN NEW.job='reminder' BEGIN SELECT RAISE(ABORT,'history unavailable'); END`));
    const first = await start();
    try {
      assert.equal((await first.runNow("reminder")).ok, true);
      assert.equal((await loadRoutineJobs(dir)).some(j => j.name === "reminder"), true);
    } finally { first.stop(); await first.drain(); }
    const blocked = await start();
    try {
      assert.equal(blocked.listStatus().some(j => j.name === "reminder"), false);
      assert.equal((await readExecutions(dir, 1, "reminder")).length, 0);
    } finally { blocked.stop(); await blocked.drain(); }
    withDb(dir, db => db.exec("DROP TRIGGER no_history"));
    const restored = await start();
    try {
      await restored.tickOnce();
      assert.equal((await loadRoutineJobs(dir)).some(j => j.name === "reminder"), false);
      assert.deepEqual((await readExecutions(dir, 2, "reminder")).map(row => row.result), ["delivered"]);
      assert.deepEqual(deliveries, ["Hello"]);
    } finally { restored.stop(); await restored.drain(); }
  }));

it("keeps one-shot task failures scheduled after restart", () =>
  withDir("once-task-failure-", async dir => {
    const job = routineRecord({ name: "task", schedule: { kind: "once", runAt: "2099-01-01T12:00:00Z" } });
    await saveRoutineJobs(dir, [job]);
    saveRoutineSession(dir, {
      id: "failed", job: "task", phase: "complete", origin: "scheduled", definition: job, report: { status: "failed" },
    });
    const registry = await setupRoutine(routineSetupDeps(dir));
    try {
      assert.equal(registry.listStatus().some(j => j.name === "task"), true);
    } finally { registry.stop(); await registry.drain(); }
  }));

it("starts the next occurrence afresh after a failure and resumes only what shutdown or an unchanged definition left open", () =>
  withDir("recurring-failure-", async dir => {
    let scripts = 0, broken = true, stopping = false;
    const { deps, prompts, notes } = routineDeps(dir, {
      recoverSessions: true,
      stopping: () => stopping,
      runScript: async () => ({ stdout: `reading ${++scripts}`, stderr: "", exitCode: broken ? 1 : 0 }),
      execute: async (_job, message) => { prompts.push(message); if (broken) throw new Error("tool unavailable"); return "done"; },
    });
    const job = routineRecord({ name: "meter", script: "read" });
    await runRoutineTick(job, deps);
    assert.equal(activeRoutineSession(dir, "meter"), undefined);
    stopping = true;
    await runRoutineTick(job, deps);
    assert.equal(activeRoutineSession(dir, "meter")?.scriptOutput?.includes("reading 2"), true);
    stopping = broken = false;
    await runRoutineTick({ ...job, prompt: "Edited by the person.", updatedAt: "edited" }, deps);
    assert.match(prompts.at(-1)!, /Edited by the person\.[\s\S]*reading 3|reading 3[\s\S]*Edited by the person\./);

    broken = true;
    const check = routineRecord({ name: "check", script: "check", noAgent: true });
    await runRoutineTick(check, deps);
    broken = false;
    await runRoutineTick(check, deps);
    assert.deepEqual([notes.at(-1), prompts.length], ["reading 5", 3], "a script-only routine never turns into a model run");
  }));

it("resends a saved result twice, five minutes apart and across a restart, without the script or a model", () =>
  withDir("delivery-retry-", async dir => {
    const start = Date.now();
    let now = 0, scripts = 0, reported = 0, stopping = false, failures = 0;
    const sent: string[] = [];
    const open = (sleep = async (ms: number): Promise<undefined> => { now += ms; return undefined; }) => new ProfileHealth(dir, async () => false, () => start + now, sleep);
    let health = open();
    const { deps, prompts } = routineDeps(dir, {
      recoverSessions: true,
      stopping: () => stopping,
      retryDelivery: (session, send) => health.delivery(session, send),
      reportError: () => { reported++; },
      runScript: async () => ({ stdout: `reading ${++scripts}`, stderr: "", exitCode: 0 }),
      notify: async text => {
        sent.push(`${text}@${now}`);
        if (failures-- <= 0) return { status: "queued" };
        if (failures % 2) throw new Error("disk full");
        return { status: "failed" };
      },
    });
    const meter = routineRecord({ name: "meter", script: "read", noAgent: true });
    await saveRoutineJobs(dir, [meter]);
    const registry = new RoutineRegistry({ dataDir: dir });
    syncRoutineRegistry(registry, [meter], deps);
    const last = async () => (await readExecutions(dir, 1, "meter"))[0]!;
    const run = async () => { sent.length = now = 0; return (await registry.runNow("meter")).ok; };

    failures = 2;
    assert.equal(await run(), true);
    assert.deepEqual([sent, reported], [["reading 1@0", "reading 1@300000", "reading 1@600000"], 0]);

    failures = 3;
    assert.equal(await run(), false);
    assert.deepEqual([sent.length, reported, (await last()).summary, activeRoutineSession(dir, "meter")], [3, 1, "reading 2", undefined]);
    assert.match((await last()).error!, /meter delivery failed/);

    failures = 2;
    sent.length = now = 0;
    const slot = new Date(start - 3_600_000);
    health = open(async () => { stopping = true; throw new Error("shutdown"); });
    await routineJobFn(meter, deps)(new AbortController().signal, slot);
    assert.equal(activeRoutineSession(dir, "meter")?.phase, "output");
    stopping = false;
    now = 100_000;
    health = open();
    assert.equal((await registry.runNow("meter")).ok, true);
    assert.deepEqual([sent, reported], [["reading 3@0", "reading 3@300000", "reading 3@600000"], 1]);
    assert.equal((await last()).scheduledAt, slot.toISOString(), "the resend does not cover a newer occurrence");
    assert.deepEqual([scripts, prompts.length], [3, 0]);

    const kept = async (over: Parameters<typeof routineRecord>[0], opts?: Parameters<typeof runRoutineTick>[2]) => {
      const job = routineRecord(over);
      await saveRoutineJobs(dir, [job]);
      sent.length = now = prompts.length = 0;
      failures = 3;
      await runRoutineTick(job, deps, opts);
      const attempts = sent.length;
      failures = 0;
      assert.equal((await runRoutineTick(job, deps, opts)).queued, true);
      return [attempts, prompts.length];
    };
    assert.deepEqual(await kept({ name: "once", schedule: { kind: "once", runAt: "2099-01-01T12:00:00Z" } }), [3, 1]);
    assert.deepEqual(await kept({ name: "case" }, { notification: { id: "a", revision: 1 } }), [1, 1], "a notification case keeps its own queue");

    failures = 3;
    sent.length = 0;
    const gone = routineRecord({ name: "gone", script: "read", noAgent: true });
    await saveRoutineJobs(dir, [gone]);
    health = open(async () => { await saveRoutineJobs(dir, []); return undefined; });
    await runRoutineTick(gone, deps);
    assert.deepEqual([sent.length, activeRoutineSession(dir, "gone")], [1, undefined], "deleting the routine cancels its resend");
  }));

it("checks the model of the bound session before running", () =>
  withDir("routine-profile-", async dir => {
    const work = createSession(dir, "Work");
    setSessionProfile(dir, work.id, "working");
    const { deps } = routineDeps(dir, {
      mainModel: "", getModelError: profile => profile === "working" ? undefined : "No model configured",
    });
    assert.equal((await runRoutineTick(routineRecord({ sessionId: work.id }), deps)).message, "all good");
    assert.match((await runRoutineTick(routineRecord(), deps)).skipReason ?? "", /No model configured/);
  }));

it("runs only the latest slot missed while suspended and does not repeat it after a restart", () =>
  withDir("suspended-hourly-", async dataDir => {
    const slot = new Date(Date.now() - 60_000);
    slot.setSeconds(0, 0);
    const calls: number[] = [];
    const start = () => {
      const registry = new RoutineRegistry({ dataDir });
      registry.register("hourly", { kind: "hourly", minute: slot.getMinutes() }, (_signal, scheduled) => { calls.push(scheduled!.getTime()); });
      registry.start();
      return registry;
    };
    await appendExecution(dataDir, { job: "hourly", ok: true, startedAt: slot.toISOString(), endedAt: slot.toISOString(), scheduledAt: slot.toISOString() });
    const suspended = start();
    await suspended.tickOnce();
    assert.deepEqual(calls, []);
    const { entries } = suspended as unknown as { entries: Map<string, { nextRunAt: Date }> };
    entries.get("hourly")!.nextRunAt = new Date(slot.getTime() - 10 * 3_600_000);
    await suspended.tickOnce();
    suspended.stop();
    const restarted = start();
    await restarted.tickOnce();
    restarted.stop();
    assert.deepEqual(calls, [slot.getTime()]);
  }));
