// Temporary per-run reservation of a pending item across competing chat, routine and worker runs.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runExecute, withDir } from "../../testing/toolkit.js";
import { createTodoTool } from "./todo.js";
import { withRunScope, withWorkerScope } from "../run-scope.js";
import type { TodoItem } from "./todo-store.js";

const chat = { sendRef: { used: false, silent: false }, chatSessionId: "s-1" };
const routine = { sendRef: { used: false, silent: false }, routineName: "daily" };
const other = { sendRef: { used: false, silent: false }, routineName: "other" };

describe("todo reservations", () => {
  it("holds an item for one run, keeps reads available and releases on success or failure", () =>
    withDir("kou-todo-reserve-", async (dir) => {
      const clock = { now: "2026-06-01T10:00:00.000Z" };
      const todo = createTodoTool({ dataDir: dir, now: () => clock.now });
      const call = (args: Record<string, unknown>) => runExecute(todo, args) as Promise<Record<string, any>>;
      const id = (await call({ action: "add", title: "Shared task" }))["created"] as string;

      await withRunScope(chat, async () => {
        const reserved = await call({ action: "get", id, reserve: true });
        assert.equal((reserved["item"] as TodoItem).id, id);
        assert.equal((await call({
          action: "update", id, title: "Owner edit",
          expectedUpdatedAt: (reserved["item"] as TodoItem).updatedAt,
        }))["ok"], true);
        assert.equal((await withRunScope(routine, () => call({ action: "get", id, reserve: true })))["busy"], true);
        assert.equal((await withRunScope(routine, () => call({ action: "update", id, title: "Hijack" })))["busy"], true);
        assert.equal((await withRunScope(routine, () => call({ action: "delete", id, resolution: "Taken" })))["busy"], true);
        assert.equal((await withRunScope(routine, () => call({ action: "notify", id })))["busy"], true);
        assert.equal((await withRunScope(routine, () => call({ action: "get", id })))["item"]["title"], "Owner edit");
        assert.equal((await withRunScope(routine, () => call({ action: "list" })))["total"], 1);
        assert.equal(
          (await withRunScope(routine, () => withWorkerScope(() => call({ action: "get", id, reserve: true }))))["busy"],
          true,
        );
      });
      assert.equal((await withRunScope(routine, () => call({ action: "update", id, title: "After success" })))["ok"], true);

      await assert.rejects(withRunScope(chat, async () => {
        await call({ action: "get", id, reserve: true });
        throw new Error("run failed");
      }), /run failed/);
      assert.equal((await withRunScope(routine, () => call({ action: "notify", id })))["ok"], true);

      await withWorkerScope(async () => {
        assert.equal((await call({ action: "get", id, reserve: true }))["ok"], true);
        assert.equal((await call({ action: "update", id, title: "Worker edit" }))["ok"], true);
      });
      assert.equal((await withRunScope(chat, () => call({ action: "get", id, reserve: true })))["ok"], true);
    }));

  it("expires a stale reservation while its run is stuck without releasing the next owner", () =>
    withDir("kou-todo-reserve-expire-", async (dir) => {
      const clock = { now: "2026-06-01T10:00:00.000Z" };
      const todo = createTodoTool({ dataDir: dir, now: () => clock.now });
      const call = (args: Record<string, unknown>) => runExecute(todo, args) as Promise<Record<string, any>>;
      const id = (await call({ action: "add", title: "Stuck task" }))["created"] as string;

      let releaseStuck!: () => void;
      const stuckClosed = new Promise<void>((resolve) => { releaseStuck = resolve; });
      let stuckReserved!: () => void;
      const stuckReady = new Promise<void>((resolve) => { stuckReserved = resolve; });
      const stuck = withRunScope(chat, async () => {
        assert.equal((await call({ action: "get", id, reserve: true }))["ok"], true);
        stuckReserved();
        await stuckClosed;
      });
      await stuckReady;

      let releaseNext!: () => void;
      const nextClosed = new Promise<void>((resolve) => { releaseNext = resolve; });
      let nextReserved!: () => void;
      const nextReady = new Promise<void>((resolve) => { nextReserved = resolve; });
      clock.now = "2026-06-01T10:31:00.000Z";
      const next = withRunScope(routine, async () => {
        assert.equal((await call({ action: "get", id, reserve: true }))["ok"], true);
        nextReserved();
        await nextClosed;
      });
      await nextReady;
      releaseStuck();
      await stuck;
      assert.equal((await withRunScope(other, () => call({ action: "update", id, title: "Blocked" })))["busy"], true);
      releaseNext();
      await next;
      assert.equal((await withRunScope(other, () => call({ action: "update", id, title: "Free" })))["ok"], true);
    }));
});
