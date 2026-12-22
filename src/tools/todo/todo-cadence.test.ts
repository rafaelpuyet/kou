import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Incoming } from "../../gateway/channel.js";
import { withDir } from "../../testing/toolkit.js";
import { createTodoFollowupScheduler, loadTodoFollowupState } from "./todo-followup.js";
import { saveTodoItems } from "./todo-store.js";
import type { TodoItem, TodoStore } from "./todo-store.js";

const T0 = Date.parse("2026-06-01T10:00:00.000Z");
const MINUTE = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

describe("adaptive todo cadence", () => {
  it("reviews a two hour deadline at 30, 75 and 100 minutes without repeats", () =>
    withDir("kou-todo-cadence-", async (dir) => {
      const createdAt = iso(T0);
      const item: TodoItem = {
        id: "t-1",
        title: "Adaptive review",
        createdAt,
        updatedAt: createdAt,
        sessionId: "s-1",
        due: iso(T0 + 120 * MINUTE),
      };
      const store: TodoStore = { next_id: 2, items: [item] };
      await saveTodoItems(dir, store);
      const clock = { now: T0 };
      const calls: Incoming[] = [];
      const followup = createTodoFollowupScheduler({
        dataDir: dir,
        schedule: async (msg) => { calls.push(msg); },
        channel: "console",
        user: "me",
        now: () => new Date(clock.now),
        sessionExists: () => true,
      });
      const tickAt = async (minutes: number): Promise<void> => {
        clock.now = T0 + minutes * MINUTE;
        await followup.tick();
      };

      await tickAt(29);
      assert.equal(calls.length, 0);
      await tickAt(30);
      assert.equal(calls.length, 1, "first fallback at 30 minutes");
      await tickAt(31);
      assert.equal(calls.length, 1, "the next minute does not repeat the review");

      await tickAt(75);
      assert.equal(calls.length, 2, "halfway through the remaining time");
      await tickAt(76);
      assert.equal(calls.length, 2);

      await tickAt(99);
      assert.equal(calls.length, 2, "a halfway below the minimum interval skips to the deadline lead");
      await tickAt(100);
      assert.equal(calls.length, 3, "final opportunity twenty minutes before the deadline");
      await tickAt(101);
      assert.equal(calls.length, 3, "a final-minute success does not trigger again");

      assert.equal((await loadTodoFollowupState(dir)).items["t-1"]?.lastSuccessAt, iso(T0 + 100 * MINUTE));
    }));
});
