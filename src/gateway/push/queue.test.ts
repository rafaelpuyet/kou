import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { eventFile } from "./event-store.js";
import { withDir } from "../../testing/toolkit.js";
import { EventQueue } from "./queue.js";

describe("the event queue", () => {
  it("pages old steps after restart, preserving late reactions and isolating sessions", () =>
    withDir("kou-history-", async dir => {
      const file = join(dir,"queue.json");
      const queue = new EventQueue(file);
      queue.seed(Array.from({length: 2500}, (_,i) =>
        ({ kind: "progress", tool: "read", detail: String(i), sessionId: i % 2 ? "other" : "kou" })));
      queue.push({ kind: "message", text: "latest" });
      queue.push({ kind: "reaction", messageId: 2501, emoji: "ok" });
      const again = new EventQueue(file);
      const page = again.history("kou","kou",NaN,2);
      assert.deepEqual(page.spoken.map(e => e.id),[2499,2501]);
      assert.equal(page.events[0]?.kind,"reaction");
      assert.deepEqual(again.history("other","kou",6,2).spoken.map(e=>e.id),[2,4]);
      assert.equal((await again.wait(0,0)).length,300);
      assert.equal(again.cursor(),2502);
    }));
  it("keeps every event across restarts, repairs an interrupted write and keeps the cursor on a failed persist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-queue-"));
    const file = join(dir, "queue.json");

    const old = Date.now() - 400 * 24 * 60 * 60 * 1000;
    writeFileSync(file, `${JSON.stringify({ id: 1, kind: "user", text: "hola", at: old })}\n`);
    appendFileSync(file, '{"kind":"message"');
    const queue = new EventQueue(file);
    queue.push({ kind: "progress", tool: "bash", detail: "ls" });
    assert.ok(queue.epoch);
    assert.ok(readFileSync(file,"utf8").includes("hola"), "original log is preserved");

    const reopened = new EventQueue(file);
    const events = reopened.since(0);
    assert.deepEqual(events.map((e) => e.kind), ["user", "progress"]);
    assert.equal(events[0]?.at, old, "the old event keeps its date");
    assert.equal(reopened.cursor(), 2, "the cursor stays where it was");
    assert.equal(reopened.epoch, queue.epoch);

    reopened.push({ kind: "message", text: "after the interrupted write" });
    const again = new EventQueue(file);
    assert.deepEqual(again.since(0).map((event) => event.id), [1, 2, 3]);
    assert.equal(again.epoch, queue.epoch);
    renameSync(eventFile(file), join(dir, "prior.sqlite"));
    mkdirSync(eventFile(file));
    assert.throws(() => again.push({ kind: "message", text: "cannot persist" }));
    assert.equal(again.cursor(), 3);
    assert.deepEqual(new EventQueue(join(dir,"prior.json")).since(3), []);
  });

  it("reads the old array format and preserves the original during migration", () => {
    const dir = mkdtempSync(join(tmpdir(), "kou-queue-legacy-"));
    const file = join(dir, "queue.json");
    writeFileSync(file, JSON.stringify({ nextId: 5, events: [{ id: 1, kind: "message", at: Date.now(), text: "before" }] }));

    const queue = new EventQueue(file);
    assert.equal(queue.since(0).length, 1);
    assert.equal(JSON.parse(readFileSync(file, "utf-8")).nextId, 5);
    const reopened = new EventQueue(file);
    assert.equal(reopened.epoch, queue.epoch);
    assert.equal(reopened.cursor(), 4);
    assert.equal(reopened.push({ kind: "message", text: "after migration" }).id, 5);
  });
});
