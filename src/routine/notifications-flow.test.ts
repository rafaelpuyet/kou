import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { policyFor, runExecute, routineSetupDeps, until, withDir } from "../testing/toolkit.js";
import { setupRoutine } from "../app/routine/routine.js";
import { buildMcpCatalog } from "../mcp/tools.js";
import { SILENT_TOKEN } from "../tools/send-message.js";
import { activeRoutineSession, latestRoutineSession, listActiveRoutineSessions, notificationSession, saveRoutineSession } from "./sessions.js";
import { createNotificationCollector, type CollectorDeps, type NotificationRoutine } from "./notification-collector.js";
import { getNotificationCursor, ingestNotificationBatch, markNotificationDispatched, type NotificationCase } from "./notification-inbox.js";
import type { RoutineNotifications } from "./notifications-config.js";
import { loadRoutineJobs, saveRoutineJobs } from "./store.js";
import { createRoutineJobTool } from "./tool.js";
import { defaultSessionId } from "../session/index.js";

const AT = "2026-12-02T10:00:00Z";
const COOLDOWN = 2_000;

function config(overrides: Partial<RoutineNotifications> = {}): RoutineNotifications {
  return { scriptPath: "collect.mjs", intervalMs: 1_000, prompt: "Read the events and decide.", cooldownMs: COOLDOWN, maxWaitMs: 60_000, ...overrides };
}

function jobFor(notifications: RoutineNotifications, name = "watch"): NotificationRoutine {
  return {
    name, prompt: "Handle whatever the watch reports.", schedule: { kind: "events" }, paused: false,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", notifications,
  };
}

/** The collector runs the script in its cwd; this one reports no new events. */
async function writeCollector(dir: string): Promise<void> {
  await writeFile(join(dir, "collect.mjs"), [
    'const cursor = process.env.KOU_NOTIFICATION_CURSOR ?? "";',
    'console.log(JSON.stringify({ cursor: cursor === "" ? "seen" : cursor, events: [] }));',
  ].join("\n"));
}

function collectorFor(dir: string, job: NotificationRoutine, extra: Partial<CollectorDeps> = {}): { collect: (job: NotificationRoutine, signal: AbortSignal) => Promise<void>; dispatched: NotificationCase[] } {
  const dispatched: NotificationCase[] = [];
  const collect = createNotificationCollector({
    dataDir: dir, workdirRoot: dir, policy: policyFor(dir), isActive: () => true,
    dispatch: async (_job, item) => { dispatched.push(item); return true; },
    ...extra,
  });
  return { collect, dispatched };
}

const ingest = (dir: string, job: NotificationRoutine, event: { id: string; group?: string; at?: string; snapshot: string }) =>
  ingestNotificationBatch(dir, job, { events: [{ at: AT, ...event }] });

/** Enough time for the window to close, measured from the last ingest. */
const afterWindow = (): Promise<void> => sleep(COOLDOWN + 350);

function caseOf(dir: string, group: string): { id: string; revision: number; dispatched: number; attempts: number; nextAttemptAt: number; dueAt: number } {
  const db = new DatabaseSync(join(dir, "kou.db"));
  try {
    const row = db.prepare(
      "SELECT id, revision, dispatched, attempts, next_attempt_at, due_at FROM notification_cases WHERE thread_id = ? AND resolution IS NULL",
    ).get(group) as { id: string; revision: number; dispatched: number; attempts: number; next_attempt_at: number; due_at: number } | undefined;
    assert.ok(row, `case ${group}`);
    return { id: row.id, revision: row.revision, dispatched: row.dispatched, attempts: row.attempts, nextAttemptAt: row.next_attempt_at, dueAt: row.due_at };
  } finally {
    db.close();
  }
}

it("groups a burst into one case per group and dispatches it once, after the window closes", () =>
  withDir("kou-notify-burst-", async (dir) => {
    await writeCollector(dir);
    const job = jobFor(config());
    const { collect, dispatched } = collectorFor(dir, job);
    const signal = new AbortController().signal;

    await ingest(dir, job, { id: "a1", group: "alice", snapshot: "first" });
    await sleep(250);
    await ingest(dir, job, { id: "a2", group: "alice", snapshot: "second" });
    await ingest(dir, job, { id: "b1", group: "bob", snapshot: "third" });
    await ingest(dir, job, { id: "e1", snapshot: "ungrouped" });
    assert.ok(caseOf(dir, "alice").dueAt < caseOf(dir, "bob").dueAt, "each group closes its own window");
    await collect(job, signal);
    assert.equal(dispatched.length, 0, "no case dispatches before due_at");

    await afterWindow();
    await collect(job, signal);
    await until(() => dispatched.length === 3, 2_000);
    const alice = dispatched.find((item) => item.group === "alice")!;
    assert.deepEqual([alice.revision, alice.events.length], [2, 2]);
    assert.deepEqual(new Set(dispatched.map((item) => item.group)), new Set(["alice", "bob", "e1"]));
    await collect(job, signal);
    await sleep(200);
    assert.equal(dispatched.length, 3, "a dispatched case does not dispatch again");
  }));

it("a restart mid-window keeps due_at and still dispatches", () =>
  withDir("kou-notify-restart-", async (dir) => {
    await writeCollector(dir);
    const job = jobFor(config());
    const { collect, dispatched } = collectorFor(dir, job);

    await ingest(dir, job, { id: "r1", group: "g", snapshot: "before restart" });
    const before = caseOf(dir, "g").dueAt;
    // A separate connection is what a process restart opens; the row must carry the window.
    assert.equal(caseOf(dir, "g").dueAt, before, "reopening the store does not move the window");

    await afterWindow();
    await collect(job, new AbortController().signal);
    await until(() => dispatched.length === 1, 2_000);
    assert.equal(dispatched[0]!.dueAt, before);
  }));

it("ingests a late event with an old at, restarts the window and deduplicates by id", () =>
  withDir("kou-notify-late-", async (dir) => {
    await writeCollector(dir);
    const job = jobFor(config());

    await ingest(dir, job, { id: "late-1", group: "g", at: "2000-01-01T00:00:00Z", snapshot: "first" });
    const first = caseOf(dir, "g").dueAt;
    await sleep(250);
    await ingest(dir, job, { id: "late-2", group: "g", at: "2000-01-01T00:00:00Z", snapshot: "delivered late" });
    assert.ok(caseOf(dir, "g").dueAt > first, "a new id restarts the window");
    await ingest(dir, job, { id: "late-1", group: "g", at: "2000-01-01T00:00:00Z", snapshot: "duplicate copy" });

    await afterWindow();
    const { collect, dispatched } = collectorFor(dir, job);
    await collect(job, new AbortController().signal);
    await until(() => dispatched.length === 1, 2_000);
    assert.equal(dispatched[0]!.revision, 2);
    assert.deepEqual(dispatched[0]!.events.map((event) => event.snapshot), ["first", "delivered late"]);
  }));

it("one trigger per routine: a notification job has no clock", () =>
  withDir("kou-notify-trigger-", async (dir) => {
    const tool = createRoutineJobTool({ dataDir: dir, policy: policyFor(dir) });
    const created = await runExecute(tool, {
      action: "create", name: "events", prompt: "Handle what arrives.", notifications: config(), sessionId: defaultSessionId(dir),
    }) as { ok?: boolean };
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.deepEqual((await loadRoutineJobs(dir)).find((record) => record.name === "events")?.schedule, { kind: "events" });
    const mixed = await runExecute(tool, {
      action: "create", name: "mixed", prompt: "Handle it.", sessionId: defaultSessionId(dir),
      schedule: { kind: "cron", expr: "0 * * * *" }, notifications: config(),
    }) as { ok?: boolean };
    assert.equal(mixed.ok, false, "a collector routine cannot also run on a clock");
    const noNotifications = await runExecute(tool, {
      action: "create", name: "orphan", prompt: "Handle it.", schedule: { kind: "events" }, sessionId: defaultSessionId(dir),
    }) as { ok?: boolean };
    assert.equal(noNotifications.ok, false, "an event schedule without a collector is dead");
  }));

it("opens a routine run, not a chat turn, when the collector has a case", () =>
  withDir("kou-notification-routine-run-", async (dir) => {
    await writeFile(join(dir, "collect.mjs"), [
      'const cursor = process.env.KOU_NOTIFICATION_CURSOR;',
      'const events = cursor ? [] : [{ id: "event-1", group: "g1", at: "2026-12-02T10:00:00Z", snapshot: "CASE-SENTINEL" }];',
      'console.log(JSON.stringify({ cursor: "cursor-1", events }));',
    ].join("\n"));
    const job = jobFor(config({ cooldownMs: undefined, maxWaitMs: undefined }));
    await saveRoutineJobs(dir, [job]);
    const seen: string[] = [];
    const routine = await setupRoutine(routineSetupDeps(dir, {
      runOnce: (async (opts: { messages?: Array<{ content: unknown }>; tools?: Record<string, unknown> }) => {
        seen.push(String(opts.messages?.[0]?.content ?? ""));
        assert.equal((await runExecute(opts.tools?.["routine"], { action: "log", name: "watch", status: "success", summary: "Case reviewed." }) as { ok?: boolean }).ok, true);
        return { text: SILENT_TOKEN };
      }) as never,
    }));
    try {
      await until(() => seen.length === 1, 6_000);
      assert.match(seen[0] ?? "", /## Notification case/);
      assert.match(seen[0] ?? "", /CASE-SENTINEL/);
      assert.match(seen[0] ?? "", /This run was opened by its notification intake/);
      await until(() => latestRoutineSession(dir, "watch")?.phase === "complete", 3_000);
      assert.equal(latestRoutineSession(dir, "watch")?.phase, "complete");
    } finally {
      routine.stop();
    }
  }));

it("runs different cases of one routine concurrently and retains each transcript", () =>
  withDir("kou-notify-parallel-", async (dir) => {
    await writeCollector(dir);
    const job = jobFor(config({ cooldownMs: undefined, maxWaitMs: undefined }));
    await saveRoutineJobs(dir, [job]);
    for (const group of ["alpha", "beta"]) {
      await ingest(dir, job, { id: group, group, snapshot: group });
    }
    let finish!: () => void;
    const both = new Promise<void>((resolve) => { finish = resolve; });
    const seen: string[] = [];
    const routine = await setupRoutine(routineSetupDeps(dir, {
      runOnce: (async (opts: { messages: Array<{ content: unknown }>; tools: Record<string, unknown> }) => {
        seen.push(String(opts.messages[0]?.content));
        await both;
        await runExecute(opts.tools["routine"], { action: "log", name: job.name, status: "success", summary: "Done." });
        return { text: SILENT_TOKEN };
      }) as never,
    }));
    try {
      await until(() => seen.length === 2, 6_000);
      const active = listActiveRoutineSessions(dir).filter((s) => s.job === job.name);
      assert.equal(new Set(active.map((s) => s.notification?.id)).size, 2);
      finish();
      routine.stop();
      await routine.drain();
      for (const session of active) {
        const stored = notificationSession(dir, job.name, session.notification!);
        assert.equal(stored?.phase, "complete");
        assert.equal(stored?.userMessage, session.userMessage);
      }
    } finally {
      routine.stop();
      finish();
      await routine.drain();
    }
  }));

it("resumes an active notification session on restart and releases claimed cases without one", () =>
  withDir("kou-notification-resume-", async (dir) => {
    await writeCollector(dir);
    const watch = jobFor(config({ cooldownMs: undefined, maxWaitMs: undefined }));
    const orphan = jobFor(config({ cooldownMs: undefined, maxWaitMs: undefined }), "orphan");
    await saveRoutineJobs(dir, [watch, orphan]);
    await ingest(dir, watch, { id: "e1", group: "g1", snapshot: "RESUME-SENTINEL" });
    await ingest(dir, orphan, { id: "e2", group: "g2", snapshot: "orphan case" });
    const resumed = caseOf(dir, "g1");
    const lost = caseOf(dir, "g2");
    await markNotificationDispatched(dir, watch, resumed.id, resumed.revision);
    await markNotificationDispatched(dir, orphan, lost.id, lost.revision);
    saveRoutineSession(dir, {
      id: "routine-resume", job: "watch", phase: "new", origin: "scheduled",
      notification: { id: resumed.id, revision: resumed.revision }, definition: watch,
    });
    const seen: string[] = [];
    const routine = await setupRoutine(routineSetupDeps(dir, {
      runOnce: (async (opts: { messages?: Array<{ content: unknown }>; tools?: Record<string, unknown> }) => {
        seen.push(String(opts.messages?.[0]?.content ?? ""));
        assert.equal((await runExecute(opts.tools?.["routine"], { action: "log", name: "watch", status: "success", summary: "Resumed case reviewed." }) as { ok?: boolean }).ok, true);
        return { text: SILENT_TOKEN };
      }) as never,
    }));
    try {
      await until(() => seen.length === 1, 3_000);
      assert.match(seen[0] ?? "", /RESUME-SENTINEL/);
      await until(() => latestRoutineSession(dir, "watch")?.phase === "complete", 3_000);
      assert.deepEqual(latestRoutineSession(dir, "watch")?.notification, { id: resumed.id, revision: resumed.revision });
      assert.equal(caseOf(dir, "g1").dispatched, 1, "a resumed run keeps its case claimed");
      const released = caseOf(dir, "g2");
      assert.deepEqual([released.dispatched, released.attempts, released.nextAttemptAt > Date.now()], [0, 1, true], "a claimed case without a live run goes back to the queue");
    } finally {
      routine.stop();
    }
  }));

it("runs a codemode collector as a function body with its cursor, rejects a missing runtime and returns its batch", () =>
  withDir("kou-notify-codemode-", async (dir) => {
    await writeFile(join(dir, ".env"), 'return { cursor: "next-" + cursor, events: [] };');
    const job = jobFor(config({ scriptPath: ".env", runtime: "codemode", cooldownMs: undefined, maxWaitMs: undefined }));
    const codes: string[] = [];
    let calls = 0;
    const { collect, dispatched } = collectorFor(dir, job, {
      runCodemode: async ({ code }) => {
        codes.push(code);
        calls += 1;
        return calls === 1
          ? { cursor: "seen-codemode", events: [{ id: "cm-1", group: "g1", at: AT, snapshot: "FROM-CODEX" }] }
          : { cursor: "seen-codemode", events: [] };
      },
    });
    const signal = new AbortController().signal;
    await collect(job, signal);
    assert.match(codes[0] ?? "", /const cursor = "";/);
    assert.match(codes[0] ?? "", /return \{ cursor: "next-" \+ cursor/);
    assert.equal(await getNotificationCursor(dir, job), "seen-codemode");
    await until(() => dispatched.length === 1, 2_000);
    assert.equal(dispatched[0]!.events[0]!.snapshot, "FROM-CODEX");
    await collect(job, signal);
    assert.match(codes[1] ?? "", /const cursor = "seen-codemode";/);
    const { collect: withoutRuntime } = collectorFor(dir, jobFor(config({ runtime: "codemode" })));
    await assert.rejects(withoutRuntime(job, signal), /codemode collector runtime is not available/);
  }));

it("runs a codemode collector with the routine's tools and wakes the routine on its events", () =>
  withDir("kou-notification-codemode-tools-", async (dir) => {
    await writeFile(join(dir, "collect.mjs"), [
      'const result = await tools.srv.ping({});',
      'const { answers } = await tools.classify({ state: result.pong, questions: { keep: { type: "binary" } } });',
      'return { cursor: "codemode-seen", events: cursor === "" ? [{ id: "cm-1", group: "g1", at: "2026-12-02T10:00:00Z", snapshot: "CODEX:" + result.pong + ":" + answers.keep }] : [] };',
    ].join("\n"));
    const job = jobFor(config({ runtime: "codemode", cooldownMs: undefined, maxWaitMs: undefined }));
    await saveRoutineJobs(dir, [job]);
    const seen: string[] = [];
    const routine = await setupRoutine(routineSetupDeps(dir, {
      mcpCatalog: () => buildMcpCatalog([{ server: "srv", name: "ping", call: async () => ({ pong: "from-mcp" }) }]),
      classify: async () => ({ model: "decision", answers: { keep: "yes" } }) as never,
      runOnce: (async (opts: { messages?: Array<{ content: unknown }>; tools?: Record<string, unknown> }) => {
        seen.push(String(opts.messages?.[0]?.content ?? ""));
        assert.equal(opts.tools?.["classify"], undefined, "classify is never a native tool");
        assert.equal((await runExecute(opts.tools?.["routine"], { action: "log", name: "watch", status: "success", summary: "Codemode case reviewed." }) as { ok?: boolean }).ok, true);
        return { text: SILENT_TOKEN };
      }) as never,
    }));
    try {
      await until(() => seen.length === 1, 6_000);
      assert.match(seen[0] ?? "", /## Notification case/);
      assert.match(seen[0] ?? "", /CODEX:from-mcp:yes/);
      assert.equal(await getNotificationCursor(dir, job), "codemode-seen");
      await until(() => latestRoutineSession(dir, "watch")?.phase === "complete", 3_000);
    } finally {
      routine.stop();
    }
  }));

it("closes an interrupted notification session when its job or case changed, releasing the claim", () =>
  withDir("kou-notification-stale-", async (dir) => {
    await writeCollector(dir);
    const base = config({ intervalMs: 60_000, cooldownMs: undefined, maxWaitMs: undefined });
    const watch = jobFor(base);
    const paused = { ...jobFor(base, "paused-watch"), paused: true };
    await saveRoutineJobs(dir, [watch, paused]);
    await ingest(dir, watch, { id: "c1", group: "changed", snapshot: "first" });
    await ingest(dir, paused, { id: "p2", group: "paused", snapshot: "while paused" });
    const changed = caseOf(dir, "changed");
    const whilePaused = caseOf(dir, "paused");
    await markNotificationDispatched(dir, watch, changed.id, changed.revision);
    await markNotificationDispatched(dir, paused, whilePaused.id, whilePaused.revision);
    saveRoutineSession(dir, {
      id: "routine-changed", job: "watch", phase: "new",
      notification: { id: changed.id, revision: changed.revision }, definition: watch,
    });
    saveRoutineSession(dir, {
      id: "routine-paused", job: "paused-watch", phase: "new",
      notification: { id: whilePaused.id, revision: whilePaused.revision }, definition: paused,
    });
    // The case moved on: its revision no longer matches the session's saved case.
    await ingest(dir, watch, { id: "c2", group: "changed", snapshot: "second" });
    const routine = await setupRoutine(routineSetupDeps(dir, {
      runOnce: (async () => { throw new Error("must not run a stale notification session"); }) as never,
    }));
    try {
      assert.deepEqual(
        [activeRoutineSession(dir, "watch"), activeRoutineSession(dir, "paused-watch"), latestRoutineSession(dir, "watch")?.phase, latestRoutineSession(dir, "paused-watch")?.phase],
        [undefined, undefined, "complete", "complete"],
      );
      assert.deepEqual([caseOf(dir, "changed").revision, caseOf(dir, "changed").dispatched, caseOf(dir, "paused").dispatched], [2, 0, 0]);
    } finally {
      routine.stop();
    }
  }));
