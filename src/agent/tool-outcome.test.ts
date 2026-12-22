import assert from "node:assert/strict";
import { test } from "node:test";
import { toolProgress } from "./tool-preview.js";

test("only successful mutations produce an outcome and only the title leaves the result", () => {
  const input = { action: "add", title: "Plan" };
  for (const output of [undefined, null, { error: "failed" }, { ok: false, created: "1" }, { ok: true }]) {
    assert.equal("outcome" in toolProgress("todo", input, output), false);
  }
  assert.deepEqual(toolProgress("todo", input, { ok: true, created: "1", item: { title: "Plan", content: "hidden" } }),
    { tool: "todo", detail: "Plan", outcome: "task-created" });
  assert.deepEqual(toolProgress("todo", { action: "delete" }, { ok: true, deleted: "1", title: "Plan", closed_logged: true }),
    { tool: "todo", detail: "Plan", outcome: "task-closed" });
  assert.deepEqual(toolProgress("routine", { action: "create" }, { ok: true, created: "watch", job: { title: "Watch" } }),
    { tool: "routine", detail: "Watch", outcome: "routine-created" });
  for (const [action, outcome] of [
    ["edit", "routine-edited"],
    ["pause", "routine-paused"],
    ["resume", "routine-resumed"],
    ["delete", "routine-deleted"],
  ] as const) {
    assert.deepEqual(toolProgress("routine", { action }, { ok: true, [action]: "watch", title: "Watch" }),
      { tool: "routine", detail: "Watch", outcome });
    assert.equal("outcome" in toolProgress("routine", { action }, { ok: true, [action]: "watch" }), false);
  }
});
