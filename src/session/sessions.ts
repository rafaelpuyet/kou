// Named chat sessions. Every session is an equal clone of the base agent: same
// prompt, tools and shared memory; only the conversation context is its own. The registry lives
// in the same SQLite database as the transcripts (kou.db), keyed by session id.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isValidModelProfileId } from "../llm/model-profiles.js";
import { LEGACY_SESSION_ID, withDb } from "./store-core.js";

export { LEGACY_SESSION_ID };
export const DEFAULT_SESSION_NAME = "Kou";
export const MAX_SESSION_NAME = 60;

export interface SessionInfo {
  id: string;
  name: string;
  default: boolean;
  createdAt: string;
  lastAt: string;
  /** Named model profile id assigned to this session; absent = the default profile. */
  modelProfile?: string;
}

export type SessionErrorCode = "invalid_name" | "duplicate_name" | "not_found" | "last_session";

export class SessionError extends Error {
  readonly code: SessionErrorCode;

  constructor(code: SessionErrorCode, message?: string) {
    super(message ?? code);
    this.name = "SessionError";
    this.code = code;
  }
}

type SessionRow = { id: string; name: string; is_default: number; created_at: string; last_at: string; model_profile: string };

function toInfo(row: SessionRow): SessionInfo {
  return {
    id: row.id,
    name: row.name,
    default: row.is_default === 1,
    createdAt: row.created_at,
    lastAt: row.last_at,
    ...(row.model_profile !== "" ? { modelProfile: row.model_profile } : {}),
  };
}

const SESSION_COLUMNS = "id, name, is_default, created_at, last_at, model_profile";

function normalizeName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, " ");
  if (name === "" || name.length > MAX_SESSION_NAME || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new SessionError("invalid_name", `Session name must be 1 to ${MAX_SESSION_NAME} characters`);
  }
  return name;
}

function assertUniqueName(db: Parameters<Parameters<typeof withDb>[1]>[0], name: string, exceptId?: string): void {
  const rows = db.prepare("SELECT id, name FROM sessions").all() as Array<{ id: string; name: string }>;
  const key = name.toLocaleLowerCase();
  if (rows.some((row) => row.id !== exceptId && row.name.toLocaleLowerCase() === key)) {
    throw new SessionError("duplicate_name", `Session "${name}" already exists`);
  }
}

function newSessionId(): string {
  return `s${randomBytes(12).toString("hex")}`;
}

/** Creates the migrated default session on first boot and guarantees exactly one default. */
export function ensureSessions(dataDir: string): SessionInfo[] {
  return withDb(dataDir, (db) => {
    const now = new Date().toISOString();
    const count = (db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
    if (count === 0) {
      db.prepare("INSERT INTO sessions(id, name, is_default, created_at, last_at) VALUES(?, ?, 1, ?, ?)").run(
        LEGACY_SESSION_ID,
        DEFAULT_SESSION_NAME,
        now,
        now,
      );
    } else if (!db.prepare("SELECT 1 FROM sessions WHERE is_default = 1 LIMIT 1").get()) {
      const oldest = db.prepare("SELECT id FROM sessions ORDER BY created_at, rowid LIMIT 1").get() as { id: string } | undefined;
      if (oldest !== undefined) db.prepare("UPDATE sessions SET is_default = 1 WHERE id = ?").run(oldest.id);
    }
    const rows = db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY created_at, rowid`).all() as SessionRow[];
    return rows.map(toInfo);
  });
}

export function listSessions(dataDir: string): SessionInfo[] {
  return ensureSessions(dataDir);
}

export function getSession(dataDir: string, id: string): SessionInfo | undefined {
  ensureSessions(dataDir);
  return withDb(dataDir, (db) => {
    const row = db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
    return row === undefined ? undefined : toInfo(row);
  });
}

export function defaultSession(dataDir: string): SessionInfo {
  ensureSessions(dataDir);
  return withDb(dataDir, (db) => {
    const row = db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE is_default = 1 ORDER BY created_at, rowid LIMIT 1`).get() as SessionRow | undefined;
    if (row === undefined) throw new SessionError("not_found", "No default session");
    return toInfo(row);
  });
}

export function defaultSessionId(dataDir: string): string {
  return defaultSession(dataDir).id;
}

/** Resolves a requested session id to a real one: omitted/blank means the default session. */
export function resolveSessionId(dataDir: string, id?: string): string {
  const wanted = (id ?? "").trim();
  if (wanted === "") return defaultSessionId(dataDir);
  if (getSession(dataDir, wanted) === undefined) {
    throw new SessionError("not_found", `Session not found: ${wanted}`);
  }
  return wanted;
}

export function createSession(dataDir: string, rawName: string): SessionInfo {
  ensureSessions(dataDir);
  const name = normalizeName(rawName);
  return withDb(dataDir, (db) => {
    assertUniqueName(db, name);
    const now = new Date().toISOString();
    const id = newSessionId();
    db.prepare("INSERT INTO sessions(id, name, is_default, created_at, last_at) VALUES(?, ?, 0, ?, ?)").run(id, name, now, now);
    return { id, name, default: false, createdAt: now, lastAt: now };
  });
}

export function renameSession(dataDir: string, id: string, rawName: string): SessionInfo {
  ensureSessions(dataDir);
  const name = normalizeName(rawName);
  return withDb(dataDir, (db) => {
    const existing = db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
    if (existing === undefined) throw new SessionError("not_found", `Session not found: ${id}`);
    assertUniqueName(db, name, id);
    db.prepare("UPDATE sessions SET name = ? WHERE id = ?").run(name, id);
    return toInfo({ ...existing, name });
  });
}

/** Assigns a named model profile id to one chat session; "" clears it back to the default profile. */
export function setSessionProfile(
  dataDir: string,
  id: string,
  rawProfile: string): SessionInfo {
  ensureSessions(dataDir);
  const profile = rawProfile.trim();
  if (profile !== "" && !isValidModelProfileId(profile)) {
    throw new SessionError("invalid_name", `Invalid model profile id: ${profile}`);
  }
  return withDb(dataDir, (db) => {
    const existing = db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
    if (existing === undefined) throw new SessionError("not_found", `Session not found: ${id}`);
    db.prepare("UPDATE sessions SET model_profile = ? WHERE id = ?").run(profile, id);
    return toInfo({ ...existing, model_profile: profile });
  });
}

export interface DeleteSessionResult {
  deleted: string;
  defaultId: string;
}

/** Deletes a session and everything private to it. Refuses to leave the installation with no sessions;
 * when the default goes, the oldest remaining session becomes the default. `archive` runs once the delete is known to be valid. */
export function deleteSession(dataDir: string, id: string, archive?: (db: DatabaseSync) => void): DeleteSessionResult {
  ensureSessions(dataDir);
  return withDb(dataDir, (db) => {
    const rows = db.prepare("SELECT id, is_default FROM sessions ORDER BY created_at, rowid").all() as Array<{ id: string; is_default: number }>;
    const target = rows.find((row) => row.id === id);
    if (target === undefined) throw new SessionError("not_found", `Session not found: ${id}`);
    if (rows.length <= 1) throw new SessionError("last_session", "The installation must keep at least one session");
    archive?.(db);
    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM review_progress WHERE session = ?").run(id);
      db.prepare("DELETE FROM review_pending WHERE session = ?").run(id);
      db.prepare("DELETE FROM turn_checkpoints WHERE session_id = ?").run(id);
      db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
      for (const table of ["messages", "meta", "summaries", "notices", "pending_subagent_results"]) {
        db.prepare(`DELETE FROM ${table} WHERE agent = ?`).run(id);
      }
      if (target.is_default === 1) {
        const next = rows.find((row) => row.id !== id);
        if (next !== undefined) db.prepare("UPDATE sessions SET is_default = 1 WHERE id = ?").run(next.id);
      }
      const promoted = db.prepare("SELECT id FROM sessions WHERE is_default = 1 LIMIT 1").get() as { id: string };
      db.exec("COMMIT");
      return { deleted: id, defaultId: promoted.id };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

/** Records activity so the session list can be ordered by recent use. */
export function touchSession(dataDir: string, id: string): void {
  ensureSessions(dataDir);
  withDb(dataDir, (db) => {
    db.prepare("UPDATE sessions SET last_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  });
}
