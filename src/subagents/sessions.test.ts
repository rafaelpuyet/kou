// The session registry the subagents keep: sessions live and expire, carry state
// and a profile, and a deleted session never comes back.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withDir } from "../testing/tmp.js";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { appendMessages, loadTranscript, withDb } from "../session/store.js";
import {
  createSession,
  getSession,
  listSessions,
  touchSession,
  updateSessionState,
  incrementRuns,
  setSessionError,
  setSessionProfile,
  deleteSession,
  sweepExpiredSessions,
  countSessions,
  saveSubagentRun,
  listSubagentRuns,
} from "./sessions.js";

describe("agent sessions", () => {
  it("creates, tracks and deletes a session, and deleting again reports nothing gone", () =>
    withDir("kou-session-", async (dir) => {
      const created = createSession(dir, { id: "s1", name: "test" });
      assert.deepEqual([created.id, created.state, created.runs], ["s1", "idle", 0]);
      assert.equal(getSession(dir, "s1")?.name, "test");
      assert.equal(getSession(dir, "nope"), undefined);

      const before = getSession(dir, "s1")!.lastUsedAt;
      const start = Date.now();
      while (Date.now() - start < 15) { /* spin */ }
      touchSession(dir, "s1");
      assert.notEqual(getSession(dir, "s1")!.lastUsedAt, before);
      updateSessionState(dir, "s1", "asking");
      incrementRuns(dir, "s1");
      incrementRuns(dir, "s1");
      setSessionError(dir, "s1", "boom");
      const tracked = getSession(dir, "s1")!;
      assert.deepEqual([tracked.state, tracked.runs, tracked.lastError], ["asking", 2, "boom"]);

      createSession(dir, { id: "s2", name: "other" });
      assert.equal(countSessions(dir), 2);
      assert.equal(listSessions(dir).length, 2);
      await appendMessages(dir, "session-s1", [{ role: "assistant", content: "result" }]);
      assert.equal(deleteSession(dir, "s1"), true);
      assert.equal((await loadTranscript(dir, "session-s1"))[0]?.content, "result");
      assert.equal(getSession(dir, "s1"), undefined);
      assert.equal(countSessions(dir), 1);
      assert.equal(deleteSession(dir, "s1"), false);
    }));

  it("stores and clears a model profile, including on an existing agent_sessions table", () =>
    withDir("kou-session-profile-", async (dir) => {
      const db = new DatabaseSync(join(dir, "kou.db"));
      try {
        db.exec(
          "CREATE TABLE agent_sessions(id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'idle', created_at TEXT NOT NULL, last_used_at TEXT NOT NULL, runs INTEGER NOT NULL DEFAULT 0, owner TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT '', goal TEXT NOT NULL DEFAULT '')",
        );
        db.prepare("INSERT INTO agent_sessions(id, name, created_at, last_used_at) VALUES('old', 'old', 't', 't')").run();
      } finally {
        db.close();
      }
      assert.equal(getSession(dir, "old")?.profile, undefined);
      setSessionProfile(dir, "old", "smart");
      assert.equal(getSession(dir, "old")?.profile, "smart");

      const created = createSession(dir, { id: "p1", name: "profiled", profile: "smart" });
      assert.equal(created.profile, "smart");
      assert.equal(listSessions(dir).find((s) => s.id === "p1")?.profile, "smart");
      setSessionProfile(dir, "p1", "flash");
      assert.equal(getSession(dir, "p1")?.profile, "flash");
      setSessionProfile(dir, "p1", "");
      assert.equal(getSession(dir, "p1")?.profile, undefined);
      assert.equal(Object.hasOwn(getSession(dir, "p1")!, "profile"), false);
    }));

  it("sweeps only expired sessions", () =>
    withDir("kou-session-sweep-", async (dir) => {
      createSession(dir, { id: "old", name: "old" });
      await appendMessages(dir, "session-old", [{ role: "user", content: "previous task" }]);
      createSession(dir, { id: "pending", name: "pending" });
      saveSubagentRun(dir, {
        version: 1, runId: "run", sessionId: "pending", name: "pending", owner: "",
        routineOwned: false, goalMode: false, goal: "resume", task: "resume", phase: "working", taskStored: true,
      });
      withDb(dir, (db) => {
        db.prepare("UPDATE agent_sessions SET last_used_at = ?")
          .run(new Date(Date.now() - 10 * 3600_000).toISOString());
      });
      createSession(dir, { id: "fresh", name: "fresh" });
      assert.deepEqual(sweepExpiredSessions(dir, 8 * 3600_000), ["old"]);
      assert.deepEqual([countSessions(dir), getSession(dir, "fresh")?.id], [2, "fresh"]);
      assert.equal(getSession(dir, "old"), undefined);
      assert.equal((await loadTranscript(dir, "session-old"))[0]?.content, "previous task");
      assert.equal(listSubagentRuns(dir)[0]?.sessionId, "pending");
      assert.equal(getSession(dir, "pending")?.id, "pending");
      assert.deepEqual(sweepExpiredSessions(dir, 8 * 3600_000), []);
    }));
});
