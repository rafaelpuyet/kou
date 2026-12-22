// The pending list a person keeps between turns: add, read, update, close with a
// resolution, and what the store does with a hand-edited file.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { allowTools, runExecute, withDir } from "../../testing/toolkit.js";
import { createTodoTool, TODO_REVIEW_OWNER_PREFIX } from "./todo.js";
import { loadTodoItems, todoItemsFile } from "./todo-store.js";
import type { TodoItem } from "./todo-store.js";
import { loadTranscript } from "../../session/store.js";
import { withRunScope } from "../run-scope.js";
import { CHAT_SESSION_ID } from "../../app/config.js";

const run = (dir: string, args: Record<string, unknown>) => runExecute(allowTools(dir)["todo"], args);
const titles = (result: unknown) => (result as { items: TodoItem[] }).items.map((i) => i.title);
const isoDate = (value: string | undefined) => !Number.isNaN(Date.parse(value ?? ""));

describe("the pending list", () => {
  it("adds, reads, updates, closes and filters items, and reports bad input instead of pretending", () =>
    withDir("kou-backlog-", async (dir) => {
      assert.deepEqual(await run(dir, {}), { total: 0, items: [] });
      const added = (await run(dir, {
        action: "add", title: "Buy milk", content: "Details", due: "2026-11-15", context: "Check",
      })) as { ok: boolean; created: string; item: TodoItem };
      assert.deepEqual(
        [added.ok, added.created, added.item.title, added.item.content, added.item.due],
        [true, "t-1", "Buy milk", "Details", "2026-11-15"],
      );
      assert.match(added.item.context ?? "", /Check$/);
      assert.ok(isoDate(added.item.createdAt));

      for (const extra of [{ title: "Call dentist" }, { title: "Urgent", due: "20-10-2026" }, { title: "Later", due: "2026-12-01" }]) {
        await run(dir, { action: "add", ...extra });
      }
      assert.equal(((await run(dir, { action: "get", id: "t-1" })) as { item: TodoItem }).item.title, "Buy milk");
      const updated = (await run(dir, {
        action: "update", id: "t-1", title: "New title", due: "", content: "", context: "Still open",
      })) as { ok: boolean; item: TodoItem };
      assert.deepEqual([updated.ok, updated.item.title, updated.item.due, updated.item.content], [true, "New title", undefined, undefined]);
      assert.match(updated.item.context ?? "", /Still open$/);

      assert.deepEqual(titles(await run(dir, { action: "list", due: "2026-11-01" })), ["Urgent"]);
      const due = (await run(dir, { action: "list", due: "01-12-2026" })) as { items: TodoItem[] };
      assert.deepEqual(due.items.map(({ title, due: itemDue }) => [title, itemDue]), [["Urgent", "20-10-2026"], ["Later", "2026-12-01"]]);

      assert.match(((await run(dir, { action: "delete", id: "t-1" })) as { error: string }).error, /resolution/);
      assert.deepEqual(await run(dir, { action: "delete", id: "t-1", resolution: "Bought it" }), {
        ok: true, deleted: "t-1", title: "New title", resolution: "Bought it", closed_logged: true, context_added: false,
      });
      assert.equal(((await run(dir, {})) as { total: number }).total, 3);

      assert.equal(((await run(dir, { action: "add" })) as { error: string }).error, "missing title");
      for (const [args, error] of [
        [{ action: "get" }, /^missing id$/],
        [{ action: "get", id: "t-99" }, /not found: t-99/],
        [{ action: "update", id: "t-99", title: "X" }, /not found/],
        [{ action: "delete", id: "t-99" }, /not found/],
        [{ action: "nope" }, /unrecognized action/],
      ] as Array<[Record<string, unknown>, RegExp]>) assert.match(((await run(dir, args)) as { error: string }).error, error);
      assert.equal(((await run(dir, {})) as { total: number }).total, 3);
    }));

  it("rejects whitespace-only titles and advances notify timestamps monotonically", () =>
    withDir("kou-backlog-todo-", async (dir) => {
      const clock = { now: "2026-06-01T10:00:00.000Z" };
      const todo = createTodoTool({ dataDir: dir, now: () => clock.now });
      const call = (args: Record<string, unknown>) => runExecute(todo, args) as Promise<Record<string, any>>;
      for (const title of ["   ", "\t\n"]) {
        assert.match(String((await call({ action: "add", title }))["error"]), /missing title/);
      }
      const created = await call({ action: "add", title: "  Buy milk  " });
      assert.equal((created["item"] as TodoItem).title, "Buy milk");
      const id = created["created"] as string;
      for (const title of ["   ", "\t"]) {
        assert.match(String((await call({ action: "update", id, title }))["error"]), /missing title/);
      }
      const edited = await call({ action: "update", id, title: "  New title  " });
      assert.equal((edited["item"] as TodoItem).title, "New title");
      const before = (edited["item"] as TodoItem).updatedAt;
      clock.now = new Date(Date.parse(before) - 60_000).toISOString();
      const notified = await call({ action: "notify", id });
      const after = (await call({ action: "get", id }))["item"] as TodoItem;
      assert.ok(Date.parse(after.updatedAt) > Date.parse(before), "notify advances updatedAt despite a stale clock");
      assert.equal(notified["at"], after.updatedAt);
      assert.match(after.context ?? "", /notified the owner$/);
    }));

  it("appends passive notices for worker changes and keeps close details in the todo log", () =>
    withDir("kou-backlog-worker-", async (dir) => {
      await run(dir, { action: "add", title: "Base item" });
      const scope = { sendRef: { used: false, silent: false }, routineName: "supervisor", nonInteractive: true };
      const result = await withRunScope(scope, async () => {
        await run(dir, { action: "add", title: "Ask for the form", content: "Trial confirmed by date" });
        await run(dir, { action: "update", id: "t-2", due: "2026-12-05", context: "Private context" });
        await run(dir, { action: "get", id: "t-2" });
        return run(dir, { action: "delete", id: "t-2", resolution: "The owner asked for the form." });
      }) as { context_added: boolean };
      assert.equal(result.context_added, true);
      const transcript = await loadTranscript(dir, CHAT_SESSION_ID);
      assert.deepEqual(transcript.map(({ role, name }) => [role, name]), Array.from({ length: 3 }, () => ["user", "todo"]));
      assert.deepEqual(transcript.map(({ content }) => content), [
        "[todo created] t-2 · Ask for the form · no due date · by: supervisor",
        "[todo edited] t-2 · Ask for the form · 2026-12-05 · by: supervisor",
        "[todo closed] t-2 · Ask for the form · 2026-12-05 · by: supervisor",
      ]);
      const closure = JSON.parse((await readFile(join(dir, "todo", "closures.jsonl"), "utf8")).trim()) as Record<string, unknown>;
      assert.deepEqual([closure["id"], closure["title"], closure["resolution"]], ["t-2", "Ask for the form", "The owner asked for the form."]);
      assert.ok(isoDate(String(closure["closedAt"])));
    }));

  it("keeps an isolated todo review silent while a worker still leaves notices", () =>
    withDir("kou-backlog-review-", async (dir) => {
      const review = {
        sendRef: { used: false, silent: false },
        sessionId: "todo-review-00000000-0000-4000-8000-000000000000",
        chatSessionId: CHAT_SESSION_ID,
        routineName: `${TODO_REVIEW_OWNER_PREFIX}${CHAT_SESSION_ID}`,
      };
      const closed = (await withRunScope(review, async () => {
        await run(dir, { action: "add", title: "Review item", content: "Inspect" });
        await run(dir, { action: "update", id: "t-1", context: "Checked" });
        return run(dir, { action: "delete", id: "t-1", resolution: "Reviewed" });
      })) as { context_added: boolean };
      assert.equal(closed.context_added, false);
      assert.deepEqual(await loadTranscript(dir, CHAT_SESSION_ID), []);
      const closure = JSON.parse((await readFile(join(dir, "todo", "closures.jsonl"), "utf8")).trim()) as Record<string, unknown>;
      assert.deepEqual([closure["id"], closure["resolution"]], ["t-1", "Reviewed"]);

      const worker = { sendRef: { used: false, silent: false }, routineName: "supervisor", nonInteractive: true };
      await withRunScope(worker, () => run(dir, { action: "add", title: "Worker item" }));
      const transcript = await loadTranscript(dir, CHAT_SESSION_ID);
      assert.deepEqual(transcript.map(({ role, name }) => [role, name]), [["user", "todo"]]);
    }));

  it("persists across instances, keeps concurrent adds and never reuses an id", () =>
    withDir("kou-backlog-", async (dir) => {
      await run(dir, { action: "add", title: "Persist me" });
      assert.deepEqual(titles(await run(dir, {})), ["Persist me"]);
      await Promise.all(["A", "B", "C"].map((title) => run(dir, { action: "add", title })));
      const store = await loadTodoItems(dir);
      assert.deepEqual([...store.items.map((i) => i.title)].sort(), ["A", "B", "C", "Persist me"]);
      assert.equal(new Set(store.items.map((i) => i.id)).size, 4);
      await run(dir, { action: "delete", id: "t-1", resolution: "done" });
      assert.equal(((await run(dir, { action: "add", title: "D" })) as { created: string }).created, `t-${store.next_id}`);
    }));

  it("reads the stored shape, skips malformed entries and reports corruption", () =>
    withDir("kou-backlog-store-", async (dir) => {
      const path = todoItemsFile(dir);
      const write = (data: unknown) => writeFile(path, typeof data === "string" ? data : JSON.stringify(data), "utf-8");
      await mkdir(dirname(path), { recursive: true });
      assert.deepEqual(await loadTodoItems(dir), { next_id: 1, items: [] });

      await write({
        next_id: 3,
        items: [
          { id: "t-1", title: "first", content: "details", context: "line", due: "2026-11-01", record: "contacts/a", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-02T00:00:00.000Z" },
          { id: "t-2", title: "second" },
        ],
      });
      const loaded = await loadTodoItems(dir);
      assert.deepEqual(
        [loaded.items[0]?.title, loaded.items[0]?.content, loaded.items[0]?.context, loaded.items[0]?.due, loaded.items[0]?.record],
        ["first", "details", "line", "2026-11-01", "contacts/a"],
      );
      assert.ok(loaded.items[1] !== undefined && isoDate(loaded.items[1].createdAt) && loaded.items[1].createdAt === loaded.items[1].updatedAt);

      await write({ next_id: 5, items: [{ id: "t-1", title: "kept" }, { id: "t-1", title: "duplicate" }, { id: "t-2" }, { title: "no id" }, "not an object"] });
      const skipped = await loadTodoItems(dir);
      assert.deepEqual([skipped.items.map((i) => i.title), skipped.next_id], [["kept"], 5]);

      await write("not json");
      await assert.rejects(loadTodoItems(dir), /items\.json corrupted: invalid JSON/);
    }));
});
