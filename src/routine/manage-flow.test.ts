// Managing routines by flow: live plan changes, maintenance, the clock, identity,
// the workplace, denied tools and scripts, chat sessions, Dreaming and profiles.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ROUTINE_PROMPT, ROUTINE_SCHEDULE, routineDeps, routineTool, runTool, withDir, writeJobs } from "../testing/toolkit.js";
import { ensureInternalRoutineJobs, loadRoutineJobs, seedDefaultRoutineJobs, type RoutineJobRecord } from "./store.js";
import { nextRunAt, RoutineRegistry } from "./registry.js";
import { syncRoutineRegistry } from "./runner.js";
import { appendExecution, readExecutions } from "./executions.js";
import { routineAgenda } from "../app/routine/routine.js";
import { withRunScope } from "../tools/run-scope.js";
import { assertWithinRoots } from "../tools/paths.js";
import { defaultSessionId } from "../session/index.js";

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("routine changes take effect in the live plan", () => {
  it("creates, pauses, resumes, edits and deletes without a restart; one-shots run once and disappear", () =>
    withDir("kou-manage-live-", async (dir) => {
      const registry = new RoutineRegistry({ dataDir: dir, tickMs: 60_000 });
      const { deps } = routineDeps(dir);
      const tool = routineTool(dir, { onChange: (records: RoutineJobRecord[]) => syncRoutineRegistry(registry, records, deps) });
      const plan = (name: string) => registry.listStatus().find((s) => s.name === name);
      registry.start();
      const id = String((await runTool(tool, { action: "create", title: "Clima y vías", schedule: ROUTINE_SCHEDULE, prompt: ROUTINE_PROMPT, sessionId: defaultSessionId(dir) }))["created"]);
      assert.equal((await routineAgenda(dir, registry))[0]?.name, "Clima y vías");
      assert.ok(plan(id)?.nextRunAt);
      await runTool(tool, { action: "pause", name: id });
      assert.deepEqual([plan(id), (await routineAgenda(dir, registry))[0]?.next], [undefined, null]);
      await runTool(tool, { action: "resume", name: id });
      const before = plan(id)?.nextRunAt ?? "";
      await runTool(tool, { action: "edit", name: id, schedule: { kind: "interval", ms: 3_600_000 } });
      assert.ok(new Date(plan(id)?.nextRunAt ?? 0) > new Date(before), "a new schedule reschedules at once");
      const kept = plan(id)?.nextRunAt;
      await runTool(tool, { action: "edit", name: id, title: "Camino al trabajo", prompt: "A different but still self-contained long task." });
      assert.equal(plan(id)?.nextRunAt, kept, "an edit that does not touch the schedule keeps the pending run");
      const [visible] = await routineAgenda(dir, registry);
      assert.deepEqual([visible?.id, visible?.name, visible?.next], [id, "Camino al trabajo", kept]);
      await runTool(tool, { action: "delete", name: id });
      assert.equal(plan(id), undefined);
      const runAt = new Date(Date.now() + 150).toISOString();
      await runTool(tool, { action: "create", name: "o", schedule: { kind: "once", runAt }, prompt: ROUTINE_PROMPT, sessionId: defaultSessionId(dir) });
      assert.equal(plan("o")?.nextRunAt, runAt);
      await writeJobs(dir, [...await loadRoutineJobs(dir), { name: "legacy", schedule: { kind: "once", runAt }, prompt: ROUTINE_PROMPT }]);
      syncRoutineRegistry(registry, await loadRoutineJobs(dir), deps);
      await pause(200);
      await registry.tickOnce();
      registry.stop();
      assert.deepEqual([plan("o"), plan("legacy")], [undefined, undefined], "a one-shot is gone once it ran");
      assert.deepEqual(await loadRoutineJobs(dir), [], "both one-shots are gone from the file, including legacy entries without timestamps");
      assert.deepEqual((await readExecutions(dir, 10)).map(({ job }) => job).sort(), ["legacy", "o"]);
    }));

  it("keeps a collector out of the clock and keeps system routines mandatory", () =>
    withDir("kou-manage-system-", async (dir) => {
      const registry = new RoutineRegistry({ dataDir: dir, tickMs: 60_000 });
      const { deps } = routineDeps(dir);
      const tool = routineTool(dir, { onChange: (records: RoutineJobRecord[]) => syncRoutineRegistry(registry, records, deps) });
      registry.start();
      await runTool(tool, { action: "create", name: "clock", schedule: ROUTINE_SCHEDULE, prompt: ROUTINE_PROMPT, sessionId: defaultSessionId(dir) });
      await runTool(tool, { action: "create", name: "events", prompt: ROUTINE_PROMPT, notifications: { scriptPath: "collect.mjs", intervalMs: 1_000, prompt: "Read the events." }, sessionId: defaultSessionId(dir) });
      const agenda = await routineAgenda(dir, registry);
      assert.deepEqual([agenda.find((r) => r.id === "events")?.eventIntervalMs, agenda.find((r) => r.id === "clock")?.eventIntervalMs], [1_000, undefined]);
      assert.ok(registry.listStatus().find((s) => s.name === "clock"));
      assert.equal(registry.listStatus().find((s) => s.name === "events"), undefined, "events are the only trigger");
      registry.stop();
      await ensureInternalRoutineJobs(dir);
      const before = await loadRoutineJobs(dir);
      for (const name of ["journal-close", "dreaming"]) {
        for (const action of ["edit", "delete", "pause", "resume"]) {
          const refused = await runTool(tool, { action, name, prompt: "hijack the behavior" });
          assert.deepEqual([refused["ok"], /system routine/.test(String(refused["error"]))], [false, true], action);
        }
      }
      assert.deepEqual(await loadRoutineJobs(dir), before);
      const listed = (await runTool(tool, { action: "list" }))["jobs"] as Array<{ internal: boolean; system: boolean; paused: boolean }>;
      assert.equal(listed.filter((j) => j.internal).every((j) => j.system && !j.paused), true);
    }));

  it("keeps a one-shot replacement when its previous run finishes", () =>
    withDir("kou-manage-replace-once-", async (dir) => {
      const registry = new RoutineRegistry({ dataDir: dir });
      let release = () => {}, started = () => {};
      const waiting = new Promise<void>((resolve) => { started = resolve; });
      const done = new Promise<void>((resolve) => { release = resolve; });
      const { deps, notes } = routineDeps(dir, { execute: async () => { started(); await done; return "Original result"; } });
      const tool = routineTool(dir, { onChange: (records: RoutineJobRecord[]) => syncRoutineRegistry(registry, records, deps) });
      const schedule = { kind: "once", runAt: "2099-01-01T00:00:00.000Z" };
      registry.start();
      try {
        assert.equal((await runTool(tool, { action: "create", name: "follow-up", prompt: ROUTINE_PROMPT, sessionId: defaultSessionId(dir), schedule: { kind: "once", runAt: new Date(Date.now() - 150).toISOString() } }))["ok"], true);
        const tick = registry.tickOnce();
        try {
          await waiting;
          assert.equal((await runTool(tool, { action: "edit", name: "follow-up", schedule }))["ok"], true);
        } finally { release(); await tick; }
        assert.deepEqual(notes, ["Original result"]);
        assert.equal(registry.listStatus().find((job) => job.name === "follow-up")?.nextRunAt, schedule.runAt);
        assert.deepEqual((await loadRoutineJobs(dir)).find((job) => job.name === "follow-up")?.schedule, schedule);
      } finally { registry.stop(); }
    }));
});

describe("reversible routine maintenance", () => {
  it("refuses routine path changes from a background run and restores a verified repair from a later chat without running the job", () =>
    withDir("kou-repair-routine-", async (dir) => {
      await seedDefaultRoutineJobs(dir);
      const oldPath = join(dir, "old", "stock.csv"), newPath = join(dir, "new", "stock.csv");
      await mkdir(join(dir, "new"));
      await writeFile(newPath, "product,stock\n");
      const settings = {
        readableRepairPath: (path: string) => assertWithinRoots(path, [dir], "readable"),
        execute: async () => { assert.fail("repair must not run the routine"); },
      };
      const tool = routineTool(dir, settings);
      const prompt = `Read \`${oldPath}\` and check today's stock.`;
      await runTool(tool, { action: "create", name: "stock", schedule: ROUTINE_SCHEDULE, prompt, sessionId: defaultSessionId(dir) });
      const initial = (await loadRoutineJobs(dir)).find((job) => job.name === "stock")!;
      const at = new Date(Date.now() + 1000).toISOString();
      await appendExecution(dir, { job: "stock", startedAt: at, endedAt: at, ok: false, error: `ENOENT: ${oldPath}` });
      await withRunScope({ sendRef: { used: false, silent: false }, routineName: "dreaming", nonInteractive: true }, async () => {
        const args = { action: "repair_path", name: "stock", oldPath, newPath, summary: "The owner moved stock.csv.", expectedUpdatedAt: initial.updatedAt };
        assert.match(String((await runTool(tool, args))["error"]), /background run cannot change routine paths/);
        assert.equal((await runTool(tool, { action: "undo_repair", name: "stock" }))["ok"], false);
        assert.equal((await runTool(tool, { action: "edit", name: "stock", prompt: "Change the job." }))["ok"], true);
        assert.equal((await runTool(tool, { action: "edit", name: "stock", prompt }))["ok"], true);
      });
      const record = (await loadRoutineJobs(dir)).find((job) => job.name === "stock")!;
      const args = { action: "repair_path", name: "stock", oldPath, newPath, summary: "The owner moved stock.csv.", expectedUpdatedAt: record.updatedAt };
      assert.equal((await runTool(tool, { ...args, expectedUpdatedAt: "stale" }))["ok"], false);
      assert.equal((await runTool(tool, args))["canUndo"], true);
      const repaired = (await loadRoutineJobs(dir)).find((job) => job.name === "stock")!;
      assert.deepEqual([repaired.prompt, repaired.pathRepairs?.at(-1)?.summary, repaired.schedule], [prompt.replace(oldPath, newPath), "The owner moved stock.csv.", record.schedule]);
      assert.equal((await runTool(tool, { action: "undo_repair", name: "stock" }))["restored"], "stock");
      assert.equal((await loadRoutineJobs(dir)).find((job) => job.name === "stock")?.prompt, prompt);
    }));
});
