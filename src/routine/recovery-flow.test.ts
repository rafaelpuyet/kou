import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { createNativeRoutines, journalSchedule } from "../app/routine-jobs.js";
import { journalPathFor, localDate } from "../memory/journal.js";
import { appendMessages, defaultSessionId } from "../session/index.js";
import { withDb } from "../storage/database.js";
import { saveRoutineSession } from "./sessions.js";
import { setupRoutine } from "../app/routine.js";
import { routineRecord, routineSetupDeps, withDir } from "../testing/toolkit.js";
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
