// A deleted chat disappears from everywhere, can be recovered whole for a week, and is then erased.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { EventQueue } from "../gateway/push/queue.js";
import { defineRoutineJob } from "../routine/jobs.js";
import { loadRoutineJobs, saveRoutineJobs, type RoutineJobRecord } from "../routine/store.js";
import { logState, loadState } from "../routine/state.js";
import { appendMessages, createSession, ensureSessions, getSession, listSessions, loadTranscript, withDb } from "../session/index.js";
import { deleteSession, renameSession } from "../session/sessions.js";
import { withDir } from "../testing/tmp.js";
import { loadTodoItems, saveTodoItems } from "../tools/todo/todo-store.js";
import { markArchive, writeArchive } from "./archive.js";
import { deleteChat, listDeletedChats, purgeChat, restoreChat, sweepTrash } from "./deleted-chats.js";

const OLD = "2026-01-01T00:00:00.000Z";
const DAY = 86_400_000;

function put(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

function routine(name: string, sessionId: string, schedule: RoutineJobRecord["schedule"]): RoutineJobRecord {
  return { ...defineRoutineJob({ name, schedule, prompt: "check", sessionId }), paused: false, createdAt: OLD, updatedAt: OLD };
}

/** The default chat with one of everything it can own, next to another chat that shares one file. */
async function world(dir: string) {
  ensureSessions(dir);
  const other = createSession(dir, "Other").id;
  const file = (stamp: string, name: string) => put(join(dir, "inbox", `${stamp.repeat(32)}-${name}`), name);
  const own = file("a", "invoice.pdf");
  const shared = file("b", "photo.png");
  const audio = file("c", "voice.wav");
  const call = "call-11111111-2222-3333-4444-555555555555";
  const recording = put(join(dir, "calls", `${call}.wav`), "call");
  const outside = put(join(dir, "elsewhere", `${"d".repeat(32)}-mine.txt`), "mine");
  const receipt = put(join(dir, "push", "voice-uploads", `${"c".repeat(32)}.json`),
    JSON.stringify({ name: "voice.wav", caption: "", sessionId: "kou" }));
  await appendMessages(dir, "kou", [
    { role: "user", content: `secret [file ${own} (application/pdf)] ${outside}` },
    { role: "assistant", content: "secret answer", raw: '{"role":"assistant"}' },
  ]);
  await appendMessages(dir, other, [{ role: "user", content: `[file ${shared} (image/png)]` }]);
  withDb(dir, (db) => {
    db.exec("INSERT INTO summaries VALUES('kou','secret summary'); INSERT INTO notices(agent,at,text) VALUES('kou','x','secret notice')");
  });
  const events = new EventQueue(join(dir, "push", "queue.json"));
  events.push({ kind: "message", text: "secret before sessions" });
  events.push({ kind: "user", sessionId: "kou", text: "secret", attachments: [
    { path: own, mime: "application/pdf", name: "invoice.pdf" }, { path: shared, mime: "image/png", name: "photo.png" }] });
  events.push({ kind: "call", sessionId: "kou", callId: call, durationSeconds: 1, turns: [] });
  events.push({ kind: "message", sessionId: other, text: "kept" });
  await saveRoutineJobs(dir, [
    routine("daily", "kou", { kind: "daily", hour: 9, minute: 0 }),
    routine("reminder", "kou", { kind: "once", runAt: OLD }),
    routine("kept", other, { kind: "daily", hour: 9, minute: 0 }),
  ]);
  await logState(dir, "daily", "secret progress");
  const todo = (id: string, sessionId: string) => ({ id, title: `todo ${id}`, sessionId, createdAt: OLD, updatedAt: OLD });
  await saveTodoItems(dir, { next_id: 3, items: [todo("t-1", "kou"), todo("t-2", other)] });
  return { other, events, own, shared, audio, recording, outside, receipt };
}

const text = (events: EventQueue, session: string) => events.since(0).filter((e) => e.sessionId === session).map((e) => e.kind);

describe("deleted chats", () => {
  it("hides everything a chat owns and restores all of it", () =>
    withDir("kou-trash-", async (dir) => {
      const w = await world(dir);
      const transcript = await loadTranscript(dir, "kou");
      assert.deepEqual(await deleteChat(dir, "kou"), { deleted: "kou", defaultId: w.other });

      assert.deepEqual(await loadTranscript(dir, "kou"), []);
      assert.deepEqual(w.events.since(0).map((e) => e.sessionId), [w.other]);
      assert.equal(withDb(dir, (db) => db.prepare("SELECT count(*) AS n FROM notices").get()?.["n"]), 0);
      assert.deepEqual((await loadRoutineJobs(dir)).map((job) => job.name), ["kept"]);
      assert.deepEqual((await loadTodoItems(dir)).items.map((item) => item.id), ["t-2"]);
      assert.deepEqual([w.own, w.audio, w.recording, w.receipt].map(existsSync), [false, false, false, false]);
      assert.deepEqual([w.shared, w.outside].map(existsSync), [true, true], "files of another chat or outside its folders stay");
      const [listed] = listDeletedChats(dir);
      assert.deepEqual([listed?.id, listed?.name, Date.parse(listed!.purgeAt) - Date.parse(listed!.deletedAt)], ["kou", "Kou", 7 * DAY]);

      renameSession(dir, w.other, "Kou");
      const before = Date.now();
      const session = await restoreChat(dir, "kou", () => false);
      assert.deepEqual([session.id, session.name, session.default], ["kou", "Kou (2)", false]);
      assert.deepEqual(await loadTranscript(dir, "kou"), transcript);
      assert.deepEqual(text(w.events, "kou"), ["message", "user", "call"], "even events from before sessions existed");
      assert.deepEqual(withDb(dir, (db) => [
        db.prepare("SELECT body FROM summaries WHERE agent='kou'").get()?.["body"],
        db.prepare("SELECT text FROM notices WHERE agent='kou'").get()?.["text"],
      ]), ["secret summary", "secret notice"]);
      const jobs = new Map((await loadRoutineJobs(dir)).map((job) => [job.name, job]));
      assert.ok(Date.parse(jobs.get("daily")!.updatedAt) >= before, "missed occurrences are not caught up");
      assert.deepEqual([jobs.get("daily")!.paused, jobs.get("reminder")!.paused], [false, true], "an overdue reminder does not fire late");
      assert.equal((await loadState(dir, "daily")).entries[0]?.summary, "secret progress");
      assert.deepEqual((await loadTodoItems(dir)).items.map((item) => item.id).sort(), ["t-1", "t-2"]);
      assert.deepEqual([w.own, w.audio, w.recording, w.receipt].map(existsSync), [true, true, true, true]);
      assert.deepEqual([listDeletedChats(dir), existsSync(join(dir, "trash", "kou"))], [[], false]);
      await assert.rejects(restoreChat(dir, "kou"), { code: "not_found" });
      await assert.rejects(purgeChat(dir, "../inbox"), { code: "not_found" });
    }));

  it("erases the chat and its files after seven days, or right away on request", () =>
    withDir("kou-trash-purge-", async (dir) => {
      const w = await world(dir);
      await deleteChat(dir, "kou");
      await sweepTrash(dir, Date.now() + 6 * DAY);
      assert.equal(listDeletedChats(dir).length, 1);
      await sweepTrash(dir, Date.now() + 7 * DAY);
      assert.deepEqual([listDeletedChats(dir), existsSync(join(dir, "trash", "kou")), existsSync(w.own)], [[], false, false]);
      assert.equal(readFileSync(w.shared, "utf8"), "photo.png");

      const { id } = createSession(dir, "Short");
      await deleteChat(dir, id);
      await purgeChat(dir, id);
      assert.deepEqual([listDeletedChats(dir), listSessions(dir).map((s) => s.id)], [[], [w.other]]);
    }));

  it("loses nothing when the process dies halfway through a delete or a restore", () =>
    withDir("kou-trash-crash-", async (dir) => {
      const w = await world(dir);
      withDb(dir, (db) => writeArchive(db, dir, "kou", Date.now()));
      await sweepTrash(dir);
      assert.equal((await loadTranscript(dir, "kou")).length, 2);
      assert.equal(existsSync(join(dir, "trash", "kou")), false, "a delete that never committed is dropped");

      deleteSession(dir, "kou", (db) => writeArchive(db, dir, "kou", Date.now()));
      await sweepTrash(dir);
      assert.deepEqual([text(w.events, "kou"), existsSync(w.own)], [[], false], "a committed delete is finished");
      assert.equal((await loadRoutineJobs(dir)).length, 1);

      markArchive(dir, "kou", "restoring");
      await sweepTrash(dir);
      assert.equal(getSession(dir, "kou")?.name, "Kou");
      assert.deepEqual([(await loadTranscript(dir, "kou")).length, (await loadRoutineJobs(dir)).length, existsSync(w.own)], [2, 3, true]);
      assert.deepEqual(text(w.events, "kou"), ["user", "call"]);
    }));
});
