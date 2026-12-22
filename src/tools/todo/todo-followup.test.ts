import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { describe, it, mock } from "node:test";
import type { Incoming } from "../../gateway/channel.js";
import { until, withDir } from "../../testing/toolkit.js";
import { runExecute } from "../../testing/toolkit.js";
import { createTodoTool } from "./todo.js";
import { createTodoFollowupScheduler, loadTodoFollowupState } from "./todo-followup.js";
import { loadTodoItems, saveTodoItems } from "./todo-store.js";
import type { TodoItem, TodoStore } from "./todo-store.js";
import { withRunScope } from "../run-scope.js";

const T0 = Date.parse("2026-06-01T10:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

function item(id: string, overrides: Partial<TodoItem> = {}): TodoItem {
  const base = iso(T0 - 60_000);
  return {
    id,
    title: `Task ${id}`,
    content: `Private detail ${id}`,
    createdAt: base,
    updatedAt: base,
    sessionId: "s-1",
    ...overrides,
  };
}

function store(...items: TodoItem[]): TodoStore {
  return { next_id: items.length + 1, items };
}

const scope = (chatSessionId?: string) => ({
  sendRef: { used: false, silent: false },
  ...(chatSessionId === undefined ? {} : { chatSessionId }),
});

const scheduler = (
  dir: string,
  clock: { now: number },
  schedule: (msg: Incoming) => Promise<unknown>,
  extra: { sessionExists?: (id: string) => boolean | Promise<boolean> } = {},
) => createTodoFollowupScheduler({
  dataDir: dir,
  schedule,
  channel: "console",
  user: "me",
  now: () => new Date(clock.now),
  sessionExists: () => true,
  ...extra,
});

describe("proactive todo progress", () => {
  it("groups due items into one internal wake per session and respects the daily cap while unchanged", () =>
    withDir("kou-todo-followup-group-", async (dir) => {
      const old = iso(T0 - 60_000);
      await saveTodoItems(dir, store(
        item("t-1", { nextCheckAt: iso(T0 - 1000), createdAt: old, updatedAt: old }),
        item("t-2", { nextCheckAt: iso(T0 - 1000), createdAt: old, updatedAt: old }),
        item("t-3", { sessionId: "s-2", nextCheckAt: iso(T0 + 48 * 60 * 60_000), createdAt: old, updatedAt: old }),
      ));
      const clock = { now: T0 };
      const calls: Incoming[] = [];
      const followup = scheduler(dir, clock, async (msg) => { calls.push(msg); });
      await followup.tick();
      assert.equal(calls.length, 1);
      assert.deepEqual([calls[0]!.sessionId, calls[0]!.name], ["s-1", "todo_followup"]);
      assert.match(calls[0]!.text, /t-1/);
      assert.match(calls[0]!.text, /t-2/);
      assert.doesNotMatch(calls[0]!.text, /Task t-1|Private detail|t-3/);

      await followup.tick();
      clock.now = T0 + 23 * 60 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 1, "an unchanged item is not reviewed again inside the same day");
      clock.now = T0 + 25 * 60 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 2);
      assert.match(calls[1]!.text, /t-1/);
      assert.match(calls[1]!.text, /t-2/);
      assert.doesNotMatch(calls[1]!.text, /t-3/);
    }));

  it("defers future checks, uses the fallback for new items, and binds items to the owning session", () =>
    withDir("kou-todo-followup-defer-", async (dir) => {
      const clock = { now: T0 };
      const todo = createTodoTool({ dataDir: dir, now: () => iso(clock.now) });
      const add = (args: Record<string, unknown>, session: string) =>
        withRunScope(scope(session), () => runExecute(todo, { action: "add", ...args }));
      const first = await add({ title: "Future check", nextCheckAt: iso(T0 + 10 * 60_000), due: "2026-06-01" }, "s-1") as { item: TodoItem };
      await add({ title: "New item" }, "s-1");
      assert.equal(first.item.sessionId, "s-1");
      assert.equal(first.item.nextCheckAt, iso(T0 + 10 * 60_000));
      assert.equal((await withRunScope(scope("s-2"), () => runExecute(todo, { action: "get", id: first.item.id })) as { item: TodoItem }).item.nextCheckAt, iso(T0 + 10 * 60_000));
      assert.equal((await withRunScope(scope("s-2"), () => runExecute(todo, { action: "list" })) as { items: TodoItem[] }).items[0]?.sessionId, "s-1");
      assert.equal((await withRunScope(scope("worker"), () => runExecute(todo, { action: "update", id: first.item.id, context: "Worker note" })) as { item: TodoItem }).item.sessionId, "s-1");
      assert.match((await runExecute(todo, { action: "update", id: first.item.id, nextCheckAt: "" }) as { item: TodoItem }).item.nextCheckAt ?? "", /^$/);
      await runExecute(todo, { action: "update", id: first.item.id, nextCheckAt: iso(T0 + 10 * 60_000) });

      const calls: Incoming[] = [];
      const followup = scheduler(dir, clock, async (msg) => { calls.push(msg); });
      await followup.tick();
      assert.equal(calls.length, 0);
      clock.now = T0 + 11 * 60_000;
      await followup.tick();
      assert.deepEqual(calls.map((msg) => msg.text.match(/t-\d+/g)), [["t-1"]]);
      clock.now = T0 + 31 * 60_000;
      await followup.tick();
      assert.deepEqual(calls.map((msg) => msg.text.match(/t-\d+/g)), [["t-1"], ["t-2"]]);
    }));

  it("persists the last successful check across restart and avoids loops when an item is edited", () =>
    withDir("kou-todo-followup-restart-", async (dir) => {
      const old = iso(T0 - 60_000);
      await saveTodoItems(dir, store(item("t-1", { nextCheckAt: iso(T0 - 1000), createdAt: old, updatedAt: old })));
      const clock = { now: T0 };
      const calls: Incoming[] = [];
      const run = (now: number) => {
        clock.now = now;
        return scheduler(dir, clock, async (msg) => { calls.push(msg); }).tick();
      };
      await run(T0);
      assert.equal(calls.length, 1);

      const todo = createTodoTool({ dataDir: dir, now: () => iso(clock.now) });
      clock.now = T0 + 2 * 60_000;
      await withRunScope(scope("s-1"), () => runExecute(todo, { action: "update", id: "t-1", context: "Edited after review" }));
      assert.equal((await loadTodoItems(dir)).items[0]?.nextCheckAt, iso(T0 - 1000), "the explicit time stays on the item");
      await run(T0 + 3 * 60_000);
      assert.equal(calls.length, 1, "an edit does not replay the already consumed explicit time");
      await run(T0 + 33 * 60_000);
      assert.equal(calls.length, 2, "the edited item falls back to its next window");
    }));

  it("rechecks queued items, skips deleted sessions and drops items removed before their wake", () =>
    withDir("kou-todo-followup-stale-", async (dir) => {
      const old = iso(T0 - 60_000);
      await saveTodoItems(dir, store(
        item("t-1", { sessionId: "s-1", nextCheckAt: iso(T0 - 1000), createdAt: old, updatedAt: old }),
        item("t-2", { sessionId: "s-2", nextCheckAt: iso(T0 - 1000), createdAt: old, updatedAt: old }),
        item("t-3", { sessionId: "deleted", nextCheckAt: iso(T0 - 1000), createdAt: old, updatedAt: old }),
      ));
      const clock = { now: T0 };
      const calls: Incoming[] = [];
      const followup = scheduler(dir, clock, async (msg) => {
        calls.push(msg);
        if (msg.sessionId === "s-1") {
          const current = await loadTodoItems(dir);
          current.items = current.items.filter((entry) => entry.id !== "t-2");
          await saveTodoItems(dir, current);
        }
      }, { sessionExists: (id) => id !== "deleted" });
      await followup.tick();
      assert.equal(calls.length, 1);
      assert.match(calls[0]!.text, /t-1/);
      assert.doesNotMatch(calls[0]!.text, /t-3/);
    }));

  it("throttles failed wakes across restarts and retries with backoff", () =>
    withDir("kou-todo-followup-retry-", async (dir) => {
      const old = iso(T0 - 60_000);
      await saveTodoItems(dir, store(item("t-1", { nextCheckAt: iso(T0 - 1000), createdAt: old, updatedAt: old })));
      const clock = { now: T0 };
      const calls: Incoming[] = [];
      const failing = scheduler(dir, clock, async (msg) => {
        calls.push(msg);
        throw new Error("turn failed");
      });
      await failing.tick();
      assert.equal(calls.length, 1);
      const failed = await loadTodoFollowupState(dir);
      assert.equal(failed.items["t-1"]?.attempts, 1);
      assert.ok(Date.parse(failed.items["t-1"]?.nextAttemptAt ?? "") > T0);

      clock.now = T0 + 10_000;
      const restarted = scheduler(dir, clock, async (msg) => { calls.push(msg); });
      await restarted.tick();
      assert.equal(calls.length, 1, "a restart keeps the retry throttle");
      clock.now = T0 + 31_000;
      await restarted.tick();
      assert.equal(calls.length, 2);
      const recovered = await loadTodoFollowupState(dir);
      assert.equal(recovered.items["t-1"]?.attempts, undefined);
      assert.equal(recovered.items["t-1"]?.nextAttemptAt, undefined);
    }));

  it("revalidates a queued wake and does not mark a skipped review as success", () =>
    withDir("kou-todo-followup-queued-", async (dir) => {
      const old = iso(T0 - 60_000);
      await saveTodoItems(dir, store(item("t-1", { nextCheckAt: iso(T0 - 1000), createdAt: old, updatedAt: old })));
      const clock = { now: T0 };
      const queued: Array<{ msg: Incoming; shouldStart?: () => Promise<boolean>; settle: () => void }> = [];
      const followup = createTodoFollowupScheduler({
        dataDir: dir,
        schedule: (msg: Incoming, shouldStart?: () => Promise<boolean>) => new Promise<void>((resolve) => {
          queued.push({ msg, shouldStart, settle: resolve });
        }),
        channel: "console",
        user: "me",
        now: () => new Date(clock.now),
        sessionExists: () => true,
      });
      const run = followup.tick();
      await until(() => queued.length === 1);
      const wake = queued[0]!;
      assert.equal(wake.msg.name, "todo_followup");
      const todo = createTodoTool({ dataDir: dir, now: () => iso(clock.now) });
      await withRunScope(scope("s-1"), () => runExecute(todo, {
        action: "update",
        id: "t-1",
        nextCheckAt: iso(T0 + 60 * 60_000),
      }));
      assert.equal(await wake.shouldStart?.(), false, "a queued wake rechecks whether the item is still due");
      wake.settle();
      await run;
      const state = await loadTodoFollowupState(dir);
      assert.equal(state.items["t-1"]?.lastSuccessAt, undefined, "a skipped review is not recorded as a success");
      assert.equal(state.items["t-1"]?.attempts, undefined);
      clock.now = T0 + 60 * 60_000;
      const calls: Incoming[] = [];
      const next = scheduler(dir, clock, async (msg) => { calls.push(msg); });
      await next.tick();
      assert.deepEqual(calls.map((msg) => msg.text.match(/t-\d+/g)), [["t-1"]], "the future explicit check still runs");
    }));

  it("keeps the first fallback and one final predeadline check for a short deadline", () =>
    withDir("kou-todo-followup-deadline-", async (dir) => {
      const created = iso(T0);
      await saveTodoItems(dir, store(item("t-1", {
        createdAt: created,
        updatedAt: created,
        due: "2026-06-01T12:00:00.000Z",
      })));
      const clock = { now: T0 };
      const calls: Incoming[] = [];
      const followup = scheduler(dir, clock, async (msg) => { calls.push(msg); });

      await followup.tick();
      assert.equal(calls.length, 0);
      clock.now = T0 + 30 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 1, "the first review happens at the 30 minute fallback");
      assert.equal((await loadTodoFollowupState(dir)).items["t-1"]?.lastSuccessAt, iso(T0 + 30 * 60_000));

      clock.now = T0 + 74 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 1, "no review happens before the adaptive fallback midpoint");
      clock.now = T0 + 75 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 2, "the adaptive midpoint review runs");
      clock.now = T0 + 99 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 2, "no review happens before the predeadline lead");
      clock.now = T0 + 100 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 3, "an unchanged item still gets the predeadline review");
      assert.equal((await loadTodoFollowupState(dir)).items["t-1"]?.lastSuccessAt, iso(T0 + 100 * 60_000));
      clock.now = T0 + 101 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 3, "the consumed predeadline review does not repeat");
    }));

  it("makes a task created due in under twenty minutes eligible immediately once", () =>
    withDir("kou-todo-followup-short-lead-", async (dir) => {
      const created = iso(T0);
      await saveTodoItems(dir, store(item("t-1", {
        createdAt: created,
        updatedAt: created,
        due: iso(T0 + 15 * 60_000),
      })));
      const clock = { now: T0 };
      const calls: Incoming[] = [];
      const followup = scheduler(dir, clock, async (msg) => { calls.push(msg); });

      await followup.tick();
      assert.equal(calls.length, 1, "a due date inside the lead makes the task due at once");
      clock.now = T0 + 60_000;
      await followup.tick();
      assert.equal(calls.length, 1, "the immediate review does not repeat");
      assert.equal((await loadTodoFollowupState(dir)).items["t-1"]?.lastSuccessAt, created);
    }));

  it("guarantees the predeadline check before a later explicit nextCheckAt and still runs it", () =>
    withDir("kou-todo-followup-explicit-", async (dir) => {
      const created = iso(T0);
      await saveTodoItems(dir, store(item("t-1", {
        createdAt: created,
        updatedAt: created,
        due: "2026-06-01T12:00:00.000Z",
        nextCheckAt: "2026-06-01T13:00:00.000Z",
      })));
      const clock = { now: T0 + 99 * 60_000 };
      const calls: Incoming[] = [];
      const followup = scheduler(dir, clock, async (msg) => { calls.push(msg); });

      await followup.tick();
      assert.equal(calls.length, 0, "no review happens before the predeadline lead");
      clock.now = T0 + 100 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 1);
      assert.equal((await loadTodoFollowupState(dir)).items["t-1"]?.lastCheckedNextCheckAt, undefined);
      clock.now = T0 + 101 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 1);
      clock.now = T0 + 180 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 2, "the future explicit check still runs");
      assert.equal((await loadTodoFollowupState(dir)).items["t-1"]?.lastCheckedNextCheckAt, "2026-06-01T13:00:00.000Z");
      clock.now = T0 + 181 * 60_000;
      await followup.tick();
      assert.equal(calls.length, 2);
    }));

  it("keeps sessions independent while a pending review hangs and persists the other success", () =>
    withDir("kou-todo-followup-inflight-", async (dir) => {
      const old = iso(T0 - 60_000);
      await saveTodoItems(dir, store(
        item("t-1", { sessionId: "s-1", nextCheckAt: iso(T0 - 1000), createdAt: old, updatedAt: old }),
        item("t-2", { sessionId: "s-2", nextCheckAt: iso(T0 + 60 * 60_000), createdAt: old, updatedAt: old }),
      ));
      const clock = { now: T0 };
      const calls: Incoming[] = [];
      const pending: Array<{ settle: () => void; shouldStart?: () => Promise<boolean> }> = [];
      const followup = createTodoFollowupScheduler({
        dataDir: dir,
        schedule: (msg: Incoming, shouldStart?: () => Promise<boolean>) => {
          calls.push(msg);
          if (msg.sessionId === "s-1") {
            return new Promise<void>((resolve) => { pending.push({ settle: resolve, shouldStart }); });
          }
          return (async () => { assert.equal(await shouldStart?.(), true); })();
        },
        channel: "console",
        user: "me",
        now: () => new Date(clock.now),
        sessionExists: () => true,
      });

      const firstTick = followup.tick();
      await until(() => pending.length === 1);
      assert.deepEqual(calls.map((msg) => msg.sessionId), ["s-1"]);
      assert.equal(await pending[0]!.shouldStart?.(), true);

      clock.now = T0 + 61 * 60_000;
      await followup.tick();
      assert.deepEqual(calls.map((msg) => msg.sessionId), ["s-1", "s-2"]);
      const afterB = await loadTodoFollowupState(dir);
      assert.equal(afterB.items["t-2"]?.lastSuccessAt, iso(clock.now));
      assert.equal(afterB.items["t-1"]?.lastSuccessAt, undefined);

      await followup.tick();
      assert.deepEqual(calls.map((msg) => msg.sessionId), ["s-1", "s-2"], "the running session is not queued twice");
      pending[0]!.settle();
      await firstTick;
      assert.equal((await loadTodoFollowupState(dir)).items["t-1"]?.lastSuccessAt, iso(clock.now));

      const restartedCalls: Incoming[] = [];
      const restarted = scheduler(dir, clock, async (msg) => { restartedCalls.push(msg); });
      await restarted.tick();
      assert.equal(restartedCalls.length, 0, "persisted successes survive a restart");
    }));
});

it("keeps every todo when the store is briefly unreadable", () =>
  withDir("kou-todo-locked-", async (dir) => {
    await saveTodoItems(dir, store(item("t-1"), item("t-2")));
    const read = mock.method(fs, "readFile", async () => { throw Object.assign(new Error("locked"), { code: "EBUSY" }); });
    syncBuiltinESMExports();
    try {
      await assert.rejects(loadTodoItems(dir), /locked/);
    } finally {
      read.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await loadTodoItems(dir)).items.length, 2);
  }));
