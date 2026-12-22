import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { policyFor, runExecute, routineSetupDeps, until, withDir } from "../testing/toolkit.js";
import { setupRoutine } from "../app/routine/routine.js";
import { defaultSessionId } from "../session/index.js";
import { createSession } from "../session/sessions.js";
import { Gateway } from "../gateway/index.js";
import { TestChannel } from "../testing/channel.js";
import { SILENT_TOKEN } from "../tools/send-message.js";
import { activeRoutineSession, latestRoutineSession } from "./sessions.js";
import { ingestNotificationBatch } from "./notification-inbox.js";
import type { NotificationRoutine } from "./notification-collector.js";
import type { RoutineNotifications } from "./notifications-config.js";
import { loadRoutineJobs, saveRoutineJobs } from "./store.js";
import { createRoutineJobTool } from "./tool.js";
import { defineRoutineJob } from "./jobs.js";
const AT = "2026-12-02T10:00:00Z";
const quiet = { log: () => undefined };

function config(overrides: Partial<RoutineNotifications> = {}): RoutineNotifications {
  return { scriptPath: "collect.mjs", intervalMs: 1_000, prompt: "Read the events and decide.", ...overrides };
}

function jobFor(notifications: RoutineNotifications, sessionId?: string, name = "watch"): NotificationRoutine {
  return {
    name, prompt: "Handle whatever the watch reports.", schedule: { kind: "events" }, paused: false,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", notifications,
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

async function writeCollector(dir: string, events = "[]"): Promise<void> {
  await writeFile(join(dir, "collect.mjs"), [
    'const cursor = process.env.KOU_NOTIFICATION_CURSOR ?? "";',
    `console.log(JSON.stringify({ cursor: "seen", events: cursor === "" ? ${events} : [] }));`,
  ].join("\n"));
}

function caseOf(dir: string, group: string): { id: string; revision: number; dispatched: number; attempts: number; nextAttemptAt: number } {
  const db = new DatabaseSync(join(dir, "kou.db"));
  try {
    const row = db.prepare(
      "SELECT id, revision, dispatched, attempts, next_attempt_at FROM notification_cases WHERE thread_id = ? AND resolution IS NULL",
    ).get(group) as { id: string; revision: number; dispatched: number; attempts: number; next_attempt_at: number } | undefined;
    assert.ok(row, `case ${group}`);
    return { id: row.id, revision: row.revision, dispatched: row.dispatched, attempts: row.attempts, nextAttemptAt: row.next_attempt_at };
  } finally {
    db.close();
  }
}

const ingest = (dir: string, job: NotificationRoutine, event: { id: string; group?: string; snapshot: string }) =>
  ingestNotificationBatch(dir, job, { events: [{ at: AT, ...event }] });

function captureGateway(handle: (text: string, sessionId: string | undefined, ctx: { sessionId?: string }) => Promise<string>, transcript: Array<{ sessionId?: string; name?: string }> = []): { gateway: Gateway; channel: TestChannel; calls: Array<{ text: string; sessionId?: string }> } {
  const channel = new TestChannel("internal");
  const calls: Array<{ text: string; sessionId?: string }> = [];
  const gateway = new Gateway({
    channels: [channel],
    session: {
      recordTurn: async (messages, sessionId) => {
        for (const message of messages) {
          if (message.role === "user") transcript.push({ ...(sessionId !== undefined ? { sessionId } : {}), ...(message.name !== undefined ? { name: message.name } : {}) });
        }
      },
    },
    handle: async (text, ctx) => {
      calls.push({ text, ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}) });
      return handle(text, ctx.sessionId, ctx);
    },
  });
  return { gateway, channel, calls };
}

it("persists the notification target across create, edit, reload and list", () =>
  withDir("kou-notify-target-", async (dir) => {
    const tool = createRoutineJobTool({ dataDir: dir, policy: policyFor(dir) });
    const sessionId = defaultSessionId(dir);
    const created = await runExecute(tool, {
      action: "create", name: "watch", prompt: "Handle whatever the watch reports.", sessionId,
      notifications: config({ target: "session" }),
    }) as { ok?: boolean };
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal((await loadRoutineJobs(dir))[0]?.notifications?.target, "session");
    const listed = (await runExecute(tool, { action: "list" })) as { jobs: Array<{ notifications?: RoutineNotifications }> };
    assert.equal(listed.jobs[0]?.notifications?.target, "session");
    const edited = await runExecute(tool, { action: "edit", name: "watch", notifications: config({ target: "isolated" }) }) as { ok?: boolean };
    assert.equal(edited.ok, true, JSON.stringify(edited));
    assert.equal((await loadRoutineJobs(dir))[0]?.notifications?.target, "isolated");
  }));

it("validates prompt and routine-only fields for the session target only", () =>
  withDir("kou-notify-target-fields-", async (dir) => {
    const tool = createRoutineJobTool({ dataDir: dir, policy: policyFor(dir), profileNames: ["flash"] });
    const sessionId = defaultSessionId(dir);
    const notifications = config({ target: "session" });
    for (const [name, extra, expected] of [
      ["no-prompt", {}, /prompt/],
      ["script", { script: "echo ready" }, /script/],
      ["skills", { skills: ["ops"] }, /skills/],
      ["profile", { profile: "flash" }, /profile/],
    ] as const) {
      const result = await runExecute(tool, {
        action: "create", name, schedule: { kind: "events" }, sessionId,
        ...(name === "no-prompt" ? {} : { prompt: "Handle the case." }), ...extra, notifications,
      }) as { ok?: boolean; error?: string };
      assert.equal(result.ok === true, false, name);
      assert.match(String(result.error), expected, name);
    }
    assert.throws(() => defineRoutineJob({
      name: "no-prompt", schedule: { kind: "events" }, prompt: "", notifications,
    }), /nonempty prompt/);
    const isolated = defineRoutineJob({
      name: "isolated", schedule: { kind: "events" }, prompt: "Handle the case.",
      notifications: config({ target: "isolated" }), script: "echo ready", skills: ["ops"], profile: "flash",
    });
    assert.deepEqual([isolated.script, isolated.skills, isolated.profile], ["echo ready", ["ops"], "flash"]);
  }));

it("routes an omitted target through the isolated routine run, not the bound chat", () =>
  withDir("kou-notify-default-", async (dir) => {
    await writeFile(join(dir, "collect.mjs"), [
      'const cursor = process.env.KOU_NOTIFICATION_CURSOR;',
      'const events = cursor ? [] : [{ id: "event-default", group: "g1", at: "2026-12-02T10:00:00Z", snapshot: "DEFAULT-ISOLATED" }];',
      'console.log(JSON.stringify({ cursor: "cursor-1", events }));',
    ].join("\n"));
    const sessionId = defaultSessionId(dir);
    await saveRoutineJobs(dir, [jobFor(config({ cooldownMs: undefined, maxWaitMs: undefined }), sessionId)]);
    const { gateway, calls } = captureGateway(async () => "should not wake chat");
    const seen: string[] = [];
    const routine = await setupRoutine(routineSetupDeps(dir, {
      gateway,
      runOnce: (async (opts: { messages?: Array<{ content: unknown }>; tools?: Record<string, unknown> }) => {
        seen.push(String(opts.messages?.[0]?.content ?? ""));
        assert.equal((await runExecute(opts.tools?.["routine"], { action: "log", name: "watch", status: "success", summary: "Reviewed." }) as { ok?: boolean }).ok, true);
        return { text: SILENT_TOKEN };
      }) as never,
    }));
    try {
      await until(() => seen.length === 1, 6_000);
      assert.match(seen[0] ?? "", /DEFAULT-ISOLATED/);
      await until(() => latestRoutineSession(dir, "watch")?.phase === "complete", 3_000);
      assert.deepEqual([calls.length, latestRoutineSession(dir, "watch")?.phase], [0, "complete"]);
    } finally {
      routine.stop();
      gateway.close();
      await routine.drain();
    }
  }));

it("delivers a session-target case as a named internal notice only to its bound chat", () =>
  withDir("kou-notify-session-", async (dir) => {
    await writeFile(join(dir, "collect.mjs"), [
      'const cursor = process.env.KOU_NOTIFICATION_CURSOR;',
      'const events = cursor ? [] : [{ id: "event-session", group: "g1", at: "2026-12-02T10:00:00Z", snapshot: "UNSAFE <script>alert(1)</script> SESSION-SENTINEL" }];',
      'console.log(JSON.stringify({ cursor: "cursor-1", events }));',
    ].join("\n"));
    const defaultId = defaultSessionId(dir);
    const bound = createSession(dir, "Bound").id;
    await saveRoutineJobs(dir, [jobFor(config({ target: "session", cooldownMs: undefined, maxWaitMs: undefined }), bound)]);
    const transcript: Array<{ sessionId?: string; name?: string }> = [];
    const { gateway, calls } = captureGateway(async () => "noted", transcript);
    let isolatedCalls = 0;
    const routine = await setupRoutine(routineSetupDeps(dir, {
      gateway,
      runOnce: (async () => { isolatedCalls += 1; throw new Error("isolated model must not run"); }) as never,
    }));
    try {
      await until(() => calls.length === 1, 6_000);
      assert.equal(calls[0]?.sessionId, bound, "only the bound chat wakes");
      assert.equal(calls.some((call) => call.sessionId === defaultId), false, "the default chat receives nothing");
      const text = calls[0]?.text ?? "";
      assert.match(text, /## Notification case/);
      assert.match(text, /Trusted assignment:\nHandle whatever the watch reports\./);
      assert.match(text, /How to read the data: Read the events and decide\./);
      assert.match(text, /Case [0-9a-f-]{36} revision 1\./);
      assert.match(text, /SESSION-SENTINEL/);
      assert.ok(text.includes("\\u003cscript>"), "untrusted payload is escaped");
      assert.equal(text.includes("<script>"), false);
      assert.deepEqual(transcript.filter((item) => item.sessionId === bound).map((item) => item.name), ["routine_notification"]);
      assert.deepEqual([isolatedCalls, activeRoutineSession(dir, "watch")], [0, undefined]);
    } finally {
      routine.stop();
      gateway.close();
      await routine.drain();
    }
  }));

it("does not redeliver a completed session notice after a restart", () =>
  withDir("kou-notify-session-restart-", async (dir) => {
    await writeCollector(dir);
    const bound = createSession(dir, "Bound").id;
    const job = jobFor(config({ target: "session", cooldownMs: undefined, maxWaitMs: undefined }), bound);
    await saveRoutineJobs(dir, [job]);
    await ingest(dir, job, { id: "restart-1", group: "g1", snapshot: "RESTART-SENTINEL" });
    const first = captureGateway(async () => "noted");
    const routine = await setupRoutine(routineSetupDeps(dir, {
      gateway: first.gateway,
    }));
    try {
      await until(() => first.calls.length === 1, 5_000);
      await until(() => latestRoutineSession(dir, "watch")?.notification !== undefined, 3_000);
    } finally {
      routine.stop();
      first.gateway.close();
      await routine.drain();
    }
    const second = captureGateway(async () => "duplicate");
    const restarted = await setupRoutine(routineSetupDeps(dir, {
      gateway: second.gateway,
    }));
    try {
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(second.calls.length, 0, "no duplicate notice after restart");
      const item = caseOf(dir, "g1");
      assert.deepEqual([item.dispatched, item.attempts, item.revision], [1, 0, 1]);
    } finally {
      restarted.stop();
      second.gateway.close();
      await restarted.drain();
    }
  }));

it("skips a queued session notice when its binding or version is stale, quietly releasing it", () =>
  withDir("kou-notify-stale-", async (dir) => {
    await writeCollector(dir);
    const bound = createSession(dir, "Bound").id;
    const job = jobFor(config({ target: "session", cooldownMs: undefined, maxWaitMs: undefined }), bound);
    await saveRoutineJobs(dir, [job]);
    await ingest(dir, job, { id: "stale-1", group: "g1", snapshot: "STALE-SENTINEL" });
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let started: () => void = () => undefined;
    const inTurn = new Promise<void>((resolve) => { started = resolve; });
    const { gateway, channel, calls } = captureGateway(async (text) => {
      if (text === "hold") { started(); await blocked; }
      return "done";
    });
    const held = gateway.incoming({ id: "user-1", user: "me", channel: channel.name, text: "hold", sessionId: bound });
    await inTurn;
    const routine = await setupRoutine(routineSetupDeps(dir, {
      gateway,
    }));
    try {
      await until(() => caseOf(dir, "g1").dispatched === 1, 5_000);
      const records = await loadRoutineJobs(dir);
      await saveRoutineJobs(dir, records.map((record) => ({ ...record, paused: true, updatedAt: new Date().toISOString() })));
      release();
      await held;
      await until(() => caseOf(dir, "g1").dispatched === 0, 3_000);
      const released = caseOf(dir, "g1");
      assert.deepEqual(calls.map((call) => call.text), ["hold"], "only the user turn ran");
      assert.deepEqual([channel.sent.length, released.attempts, released.nextAttemptAt > Date.now()], [0, 1, true]);
    } finally {
      release();
      routine.stop();
      gateway.close();
      await routine.drain();
    }
  }));

it("keeps a failed session notice quiet and retries it from the durable case", () =>
  withDir("kou-notify-failed-", async (dir) => {
    await writeCollector(dir);
    const bound = createSession(dir, "Bound").id;
    const job = jobFor(config({ target: "session", cooldownMs: undefined, maxWaitMs: undefined }), bound);
    await saveRoutineJobs(dir, [job]);
    await ingest(dir, job, { id: "failed-1", group: "g1", snapshot: "RETRY-SENTINEL" });
    let attempts = 0;
    const delivered: Array<{ text: string; sessionId?: string }> = [];
    const { gateway, channel, calls } = captureGateway(async (text, sessionId) => {
      attempts += 1;
      if (attempts === 1) throw new Error("provider 502");
      delivered.push({ text, ...(sessionId !== undefined ? { sessionId } : {}) });
      return "ok";
    });
    const routine = await setupRoutine(routineSetupDeps(dir, {
      gateway,
    }));
    try {
      await until(() => attempts === 1 && caseOf(dir, "g1").dispatched === 0, 5_000);
      const failed = caseOf(dir, "g1");
      assert.deepEqual([channel.sent.length, failed.attempts, failed.nextAttemptAt > Date.now()], [0, 1, true], "failure stays quiet with a retry window");
      const db = new DatabaseSync(join(dir, "kou.db"));
      try {
        db.prepare("UPDATE notification_cases SET next_attempt_at = 0 WHERE thread_id = ?").run("g1");
      } finally {
        db.close();
      }
      await until(() => delivered.length === 1, 5_000);
      assert.equal(delivered[0]?.sessionId, bound);
      assert.match(delivered[0]?.text ?? "", /RETRY-SENTINEL/);
      assert.deepEqual([caseOf(dir, "g1").dispatched, channel.sent.length, calls.length], [1, 0, 2]);
    } finally {
      routine.stop();
      gateway.close();
      await routine.drain();
    }
  }));
