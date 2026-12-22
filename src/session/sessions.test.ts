// Sessions: every profile starts with one default session; sessions are equal named
// clones, names are unique, and deleting one takes its transcript without leaving zero.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withDir } from "../testing/tmp.js";
import { appendMessages, loadTranscript } from "./store.js";
import {
  DEFAULT_SESSION_NAME,
  LEGACY_SESSION_ID,
  SessionError,
  createSession,
  defaultSession,
  defaultSessionId,
  deleteSession,
  ensureSessions,
  getSession,
  listSessions,
  renameSession,
  resolveSessionId,
  setSessionProfile,
} from "./sessions.js";

const isError = (code: string) => (err: unknown) => err instanceof SessionError && err.code === code;

describe("sessions", () => {
  it("migrates the existing conversation into the default session", () =>
    withDir("kou-sessions-", async (dir) => {
      const sessions = ensureSessions(dir);
      assert.deepEqual(sessions.map((s) => [s.id, s.name, s.default]), [[LEGACY_SESSION_ID, DEFAULT_SESSION_NAME, true]]);
      assert.equal(defaultSessionId(dir), LEGACY_SESSION_ID);
      assert.equal(resolveSessionId(dir), LEGACY_SESSION_ID);
    }));

  it("creates equal sessions with unique names and resolves by id", () =>
    withDir("kou-sessions-", async (dir) => {
      const finanzas = createSession(dir, "  Finanzas  ");
      assert.deepEqual([finanzas.name, finanzas.default, finanzas.id !== LEGACY_SESSION_ID], ["Finanzas", false, true]);
      assert.throws(() => createSession(dir, "finanzas"), isError("duplicate_name"));
      assert.throws(() => createSession(dir, "   "), isError("invalid_name"));
      assert.equal(listSessions(dir).length, 2);
      assert.equal(resolveSessionId(dir, finanzas.id), finanzas.id);
      assert.equal(resolveSessionId(dir, ""), LEGACY_SESSION_ID);
      assert.equal(defaultSession(dir).id, LEGACY_SESSION_ID);
    }));

  it("renames without breaking the id and rejects duplicates", () =>
    withDir("kou-sessions-", async (dir) => {
      const finanzas = createSession(dir, "Finanzas");
      const renamed = renameSession(dir, finanzas.id, "Cuentas");
      assert.deepEqual([renamed.id, renamed.name], [finanzas.id, "Cuentas"]);
      assert.throws(() => renameSession(dir, finanzas.id, DEFAULT_SESSION_NAME), isError("duplicate_name"));
      assert.throws(() => renameSession(dir, "missing", "Otra"), isError("not_found"));
    }));

  it("deletes a session with its transcript and promotes the default, never leaving zero", () =>
    withDir("kou-sessions-", async (dir) => {
      const finanzas = createSession(dir, "Finanzas");
      await appendMessages(dir, LEGACY_SESSION_ID, [{ role: "user", content: "hola principal" }]);
      await appendMessages(dir, finanzas.id, [{ role: "user", content: "hola finanzas" }]);
      const result = deleteSession(dir, LEGACY_SESSION_ID);
      assert.deepEqual([result.deleted, result.defaultId], [LEGACY_SESSION_ID, finanzas.id]);
      assert.equal(getSession(dir, LEGACY_SESSION_ID), undefined);
      assert.equal(defaultSessionId(dir), finanzas.id);
      assert.deepEqual(await loadTranscript(dir, LEGACY_SESSION_ID), []);
      assert.deepEqual((await loadTranscript(dir, finanzas.id)).map((m) => m.content), ["hola finanzas"]);
      assert.throws(() => deleteSession(dir, finanzas.id), isError("last_session"));
    }));

  it("assigns and clears a model profile per session, including an older sessions table", () =>
    withDir("kou-sessions-profile-", async (dir) => {
      const old = new DatabaseSync(join(dir, "kou.db"));
      old.exec(
        "CREATE TABLE sessions(id TEXT PRIMARY KEY, name TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_at TEXT NOT NULL)",
      );
      old.prepare("INSERT INTO sessions(id, name, is_default, created_at, last_at) VALUES(?, ?, 1, ?, ?)")
        .run(LEGACY_SESSION_ID, DEFAULT_SESSION_NAME, "t", "t");
      old.close();
      assert.equal(getSession(dir, LEGACY_SESSION_ID)?.modelProfile, undefined);

      const finanzas = createSession(dir, "Finanzas");
      assert.equal(setSessionProfile(dir, finanzas.id, " smart ").modelProfile, "smart");
      assert.equal(getSession(dir, finanzas.id)?.modelProfile, "smart");
      assert.equal(renameSession(dir, finanzas.id, "Cuentas").modelProfile, "smart");
      assert.equal(setSessionProfile(dir, finanzas.id, "").modelProfile, undefined);
      assert.equal(setSessionProfile(dir, LEGACY_SESSION_ID, "flash").modelProfile, "flash");
      assert.throws(() => setSessionProfile(dir, finanzas.id, "bad name"), isError("invalid_name"));
      assert.throws(() => setSessionProfile(dir, "missing", "smart"), isError("not_found"));
    }));
});
