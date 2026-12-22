import assert from "node:assert/strict";
import { it } from "node:test";
import { createRecordTool } from "./tool.js";
import { getSet } from "./store.js";
import { createTodoTool } from "../tools/todo/todo.js";
import { loadTodoItems } from "../tools/todo/todo-store.js";
import { runExecute } from "../testing/toolkit.js";
import { withDir } from "../testing/tmp.js";

type Any = Record<string, any>;

function tools(dir: string) {
  return { record: createRecordTool({ dataDir: dir }), todo: createTodoTool({ dataDir: dir }) };
}

async function seed(dir: string) {
  const { record, todo } = tools(dir);
  assert.equal((await runExecute(record, {
    action: "set_save", set: "contacts", description: "People who write on WhatsApp",
    tags: ["lead", "student", "archived"],
  }) as Any).ok, true);
  assert.equal((await runExecute(record, {
    action: "save", set: "contacts", identifier: "+56911112222", platform: "whatsapp",
    title: "Ana", content: "# Ana\n\nPrefers mornings.",
    context: "- 02-12-2026 10:00 — waiting for budget approval.", tags: ["lead"],
  }) as Any).ok, true);
  return { record, todo };
}

it("creates a set with its vocabulary and reads a record back with one identifier", () =>
  withDir("kou-record-basic-", async (dir) => {
    const { record } = await seed(dir);
    const got = await runExecute(record, { action: "get", ref: "contacts/+56911112222" }) as Any;
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.deepEqual([got.record.ref, got.record.platform, got.record.tags, got.record.links, got.record.todos], ["contacts/+56911112222", "whatsapp", ["lead"], [], []]);
    assert.match(got.record.content, /mornings/);
    assert.match(got.record.context, /02-12-2026/);
  }));

it("rejects invalid changes and updates only at the revision that was read", () =>
  withDir("kou-record-guards-", async (dir) => {
    const { record } = await seed(dir);
    const badTag = await runExecute(record, { action: "save", set: "contacts", identifier: "+56999999999", title: "Other", tags: ["invented"] }) as Any;
    assert.match(badTag.error, /not in this set/);
    await runExecute(record, { action: "set_save", set: "email", tags: ["lead"] });
    const duplicate = await runExecute(record, { action: "save", set: "email", identifier: "+56911112222", title: "Ana by email" }) as Any;
    assert.match(duplicate.error, /already belongs to contacts/);
    const rejected = await runExecute(record, {
      action: "set_save", set: "contacts", description: "Text that must not stay", tags: ["student"],
    }) as Any;
    assert.match(rejected.error, /in use by a record/);
    const current = await getSet(dir, "contacts");
    assert.deepEqual([current?.description, current?.tags], ["People who write on WhatsApp", ["archived", "lead", "student"]]);

    const before = (await runExecute(record, { action: "get", ref: "contacts/+56911112222" }) as Any).record;
    const updated = await runExecute(record, {
      action: "save", ref: before.ref, context: "- 03-12-2026 09:00 — approved the budget; still to schedule.", expectedUpdatedAt: before.updatedAt,
    }) as Any;
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.match(updated.record.context, /approved/);
    const stale = await runExecute(record, { action: "save", ref: before.ref, title: "Ana P.", expectedUpdatedAt: before.updatedAt }) as Any;
    assert.match(stale.error, /changed since/);
  }));

it("searches by text, set and tag, pages the total, and keeps archived records searchable", () =>
  withDir("kou-record-search-", async (dir) => {
    const { record } = await seed(dir);
    for (const id of ["+56922223333", "+56933334444"]) {
      await runExecute(record, { action: "save", set: "contacts", identifier: id, title: id });
    }
    const page = await runExecute(record, { action: "search", set: "contacts", limit: 2 }) as Any;
    assert.deepEqual([page.total, page.records.length, page.nextOffset], [3, 2, 2]);
    const byText = await runExecute(record, { action: "search", q: "mornings" }) as Any;
    assert.deepEqual([byText.total, byText.records[0].ref], [1, "contacts/+56911112222"]);
    await runExecute(record, { action: "save", ref: "contacts/+56911112222", tags: ["lead", "archived"] });
    const archived = await runExecute(record, { action: "search", tag: "archived" }) as Any;
    assert.deepEqual([archived.total, archived.records[0].tags.sort()], [1, ["archived", "lead"]]);
    assert.equal((await runExecute(record, { action: "search", q: "Ana" }) as Any).total, 1);
  }));

it("moves a record to another set, links both directions, and keeps raw for editing", () =>
  withDir("kou-record-links-", async (dir) => {
    const { record, todo } = await seed(dir);
    await runExecute(record, { action: "set_save", set: "email", tags: ["lead"] });
    const moved = await runExecute(record, { action: "save", ref: "contacts/+56911112222", set: "email" }) as Any;
    assert.deepEqual([moved.ok, moved.record.ref, moved.record.set], [true, "email/+56911112222", "email"]);
    assert.match(((await runExecute(record, { action: "get", ref: "contacts/+56911112222" }) as Any).error), /not found/);
    assert.match(((await runExecute(record, { action: "save", ref: "email/+56911112222", identifier: "other" }) as Any).error), /cannot change its identifier/);

    await runExecute(record, { action: "save", set: "email", identifier: "ana@example.com", platform: "email", title: "Ana (email)", content: "# Ana\n\nHer email." });
    assert.equal((await runExecute(record, { action: "link", ref: "email/+56911112222", to: "email/ana@example.com", type: "same person" }) as Any).ok, true);
    await runExecute(todo, { action: "add", title: "Call", record: "email/+56911112222" });
    const phone = (await runExecute(record, { action: "get", ref: "email/+56911112222" }) as Any).record;
    const mail = (await runExecute(record, { action: "get", ref: "email/ana@example.com" }) as Any).record;
    assert.deepEqual([phone.links[0].direction, phone.links[0].record.ref, mail.links[0].direction], ["to", "email/ana@example.com", "from"]);
    const only = (await runExecute(record, { action: "get", ref: "email/+56911112222", raw: true }) as Any).record;
    assert.deepEqual([only.ref, only.links, only.todos], ["email/+56911112222", [], []]);
    await runExecute(record, { action: "unlink", ref: "email/+56911112222", to: "email/ana@example.com", type: "same person" });
    assert.deepEqual((await runExecute(record, { action: "get", ref: "email/+56911112222" }) as Any).record.links, []);
  }));

it("a todo points to a record, both reads return the other side, and the link can be dropped", () =>
  withDir("kou-record-todo-", async (dir) => {
    const { record, todo } = await seed(dir);
    const added = await runExecute(todo, {
      action: "add", title: "Confirm the budget with Ana", content: "Answered that she reviews it today.", record: "contacts/+56911112222",
    }) as Any;
    assert.deepEqual([added.ok, added.item.record], [true, "contacts/+56911112222"]);
    const todoRead = await runExecute(todo, { action: "get", id: added.created }) as Any;
    assert.deepEqual([todoRead.item.record, todoRead.record.ref], ["contacts/+56911112222", "contacts/+56911112222"]);
    const recordRead = await runExecute(record, { action: "get", ref: "contacts/+56911112222" }) as Any;
    assert.deepEqual([recordRead.record.todos.length, recordRead.record.todos[0].id], [1, added.created]);
    assert.equal((await runExecute(todo, { action: "list" }) as Any).items[0].record, "contacts/+56911112222");
    assert.match(((await runExecute(todo, { action: "add", title: "No record", record: "contacts/does-not-exist" }) as Any).error), /record not found/);
    const cleared = await runExecute(todo, {
      action: "update", id: added.created, record: "", expectedUpdatedAt: added.item.updatedAt,
    }) as Any;
    assert.deepEqual([cleared.ok, cleared.item.record], [true, undefined]);
    assert.deepEqual((await runExecute(record, { action: "get", ref: "contacts/+56911112222" }) as Any).record.todos, []);
  }));

it("keeps stored todo references working after a record moves sets, without rewriting them", () =>
  withDir("kou-record-move-todo-", async (dir) => {
    const { record, todo } = tools(dir);
    await runExecute(record, { action: "set_save", set: "contacts" });
    await runExecute(record, { action: "set_save", set: "email" });
    const created = await runExecute(record, {
      action: "save", set: "contacts", identifier: "E17", title: "Unit E17",
    }) as Any;
    const added = await runExecute(todo, {
      action: "add", title: "Call unit E17", record: created.record.ref,
    }) as Any;
    assert.deepEqual([created.ok, added.ok], [true, true]);
    assert.equal((await runExecute(record, {
      action: "save", ref: created.record.ref, set: "email",
    }) as Any).ok, true);

    const restarted = tools(dir);
    const read = await runExecute(restarted.todo, { action: "get", id: added.created }) as Any;
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.deepEqual([read.item.record, read.record.ref], ["email/E17", "email/E17"]);
    assert.equal((await runExecute(restarted.todo, { action: "list" }) as Any).items[0].record, "email/E17");
    const edited = await runExecute(restarted.todo, {
      action: "update", id: added.created, context: "Record moved to email.",
    }) as Any;
    assert.deepEqual([edited.ok, edited.item.record], [true, "email/E17"]);
    const linked = await runExecute(restarted.record, { action: "get", ref: "email/E17" }) as Any;
    assert.deepEqual(linked.record.todos.map((item: Any) => item.id), [added.created]);
    assert.match((await runExecute(restarted.record, { action: "get", ref: "contacts/E17" }) as Any).error, /not found/);
    assert.match((await runExecute(restarted.todo, {
      action: "add", title: "Stale", record: "contacts/E17",
    }) as Any).error, /record not found/);
    assert.equal((await loadTodoItems(dir)).items[0]?.record, "contacts/E17");
  }));
