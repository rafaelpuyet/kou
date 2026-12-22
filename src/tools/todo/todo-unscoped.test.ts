// Reserving outside a run returns an error without leaving a lease behind.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runExecute, withDir } from "../../testing/toolkit.js";
import { createTodoTool } from "./todo.js";
import { withRunScope } from "../run-scope.js";

describe("todo unscoped reservation", () => {
  it("rejects reserve without an active run and leaves the item claimable", () =>
    withDir("kou-todo-unscoped-", async (dir) => {
      const todo = createTodoTool({ dataDir: dir });
      const call = (args: Record<string, unknown>) => runExecute(todo, args) as Promise<Record<string, any>>;
      const id = (await call({ action: "add", title: "Task" }))["created"] as string;

      const rejected = await call({ action: "get", id, reserve: true });
      assert.match(String(rejected["error"]), /active run/);

      const chat = { sendRef: { used: false, silent: false }, chatSessionId: "s-1" };
      const reserved = await withRunScope(chat, () => call({ action: "get", id, reserve: true }));
      assert.equal(reserved["ok"], true);
    }));
});
