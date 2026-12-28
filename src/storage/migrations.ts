// Versioned data migrations for kou.db. Every persisted-shape change adds a numbered entry;
// pending entries run in order inside a transaction, with a copy of the database taken first.
// If a migration throws, the entire upgrade rolls back to the starting version.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { writeFileAtomicSync } from "../atomic.js";
import type { PendingUpdate } from "../update/install-fs.js";
import { migrateRoutineExecutions } from "./execution-migration.js";
import {
  BASELINE_SCHEMA,
  MODEL_CAPABILITIES_SCHEMA,
  PAIR_LIMITS_SCHEMA,
  PUSH_SCHEMA,
  RUNTIME_SCHEMA,
} from "./schema.js";
export { PAIR_LIMITS_SCHEMA, PUSH_SCHEMA } from "./schema.js";

export interface MigrationContext {
  dataDir: string;
  dbFile: string;
}

export interface Migration {
  version: number;
  name: string;
  up: (db: DatabaseSync, ctx: MigrationContext) => void;
}

const KEEP_BACKUPS = 5;

function legacyPublicKey(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const raw = Buffer.from(value, "base64");
  return raw.length === 32 ? raw.toString("base64") : null;
}

function importLegacyPushState(db: DatabaseSync, dataDir: string): void {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dataDir, "push", "devices.json"), "utf-8"));
  } catch {
    return;
  }
  if (typeof raw !== "object" || raw === null) return;
  const source = raw as { devices?: unknown; codes?: unknown };
  const insertDevice = db.prepare(
    `INSERT OR IGNORE INTO push_devices(id, name, token_hash, public_key, created_at, last_seen, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const value of Array.isArray(source.devices) ? source.devices : []) {
    if (typeof value !== "object" || value === null) continue;
    const row = value as Record<string, unknown>;
    const id = typeof row["id"] === "string" ? row["id"].trim() : "";
    const tokenHash = typeof row["tokenHash"] === "string" ? row["tokenHash"].trim() : "";
    const createdAt = typeof row["createdAt"] === "number" && Number.isFinite(row["createdAt"])
      ? row["createdAt"]
      : null;
    if (id === "" || tokenHash === "" || createdAt === null) continue;
    const name = typeof row["name"] === "string" && row["name"].trim() !== "" ? row["name"].trim() : "phone";
    const lastSeen = typeof row["lastSeen"] === "number" && Number.isFinite(row["lastSeen"])
      ? row["lastSeen"]
      : null;
    const revokedAt = typeof row["revokedAt"] === "number" && Number.isFinite(row["revokedAt"])
      ? row["revokedAt"]
      : null;
    insertDevice.run(id, name, tokenHash, legacyPublicKey(row["publicKey"]), createdAt, lastSeen, revokedAt);
  }
  const insertCode = db.prepare("INSERT OR IGNORE INTO push_codes(code, expires_at) VALUES (?, ?)");
  for (const value of Array.isArray(source.codes) ? source.codes : []) {
    if (typeof value !== "object" || value === null) continue;
    const row = value as Record<string, unknown>;
    const code = typeof row["code"] === "string" ? row["code"].trim().toUpperCase() : "";
    const expiresAt = typeof row["expiresAt"] === "number" && Number.isFinite(row["expiresAt"])
      ? row["expiresAt"]
      : null;
    if (code === "" || expiresAt === null) continue;
    insertCode.run(code, expiresAt);
  }
}

function migrateSessions(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions(
      id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'idle',
      created_at TEXT NOT NULL, last_used_at TEXT NOT NULL, runs INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS subagent_runs(
      session_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turn_checkpoints(
      session_id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, owner TEXT NOT NULL,
      state TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS routine_sessions(
      id TEXT PRIMARY KEY, job TEXT NOT NULL, state TEXT NOT NULL, active INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_routine_active ON routine_sessions(job, active);
    CREATE INDEX IF NOT EXISTS idx_routine_pending ON routine_sessions(active) WHERE active = 1;
    CREATE INDEX IF NOT EXISTS idx_routine_case ON routine_sessions(
      job, json_extract(state, '$.notification.id'), json_extract(state, '$.notification.revision')
    ) WHERE json_extract(state, '$.notification.id') IS NOT NULL;
  `);
  // Previous installations added these fields lazily, so databases at the same version can differ.
  const add = (table: string, column: string, type: string): boolean => {
    if (db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column)) return false;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    return true;
  };
  add("messages", "raw", "TEXT");
  add("sessions", "model_profile", "TEXT NOT NULL DEFAULT ''");
  for (const column of ["owner", "goal", "profile"]) add("agent_sessions", column, "TEXT NOT NULL DEFAULT ''");
  add("agent_sessions", "closed_at", "TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS idx_active_agents ON agent_sessions(last_used_at) WHERE closed_at IS NULL");
  for (const column of ["opened_at", "due_at"]) {
    if (add("notification_cases", column, "INTEGER NOT NULL DEFAULT 0")) {
      db.exec(`UPDATE notification_cases SET ${column} = changed_at WHERE resolution IS NULL`);
    }
  }
  add("notification_cases", "attempts", "INTEGER NOT NULL DEFAULT 0");
  add("notification_cases", "next_attempt_at", "INTEGER NOT NULL DEFAULT 0");
  add("notification_cases", "last_error", "TEXT");
}


export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "baseline",
    up: (db) => {
      db.exec(BASELINE_SCHEMA);
    },
  },
  {
    version: 2,
    name: "push devices in sqlite",
    up: (db, ctx) => {
      db.exec(PUSH_SCHEMA);
      importLegacyPushState(db, ctx.dataDir);
    },
  },
  { version: 3, name: "session history and pending work", up: migrateSessions },
  { version: 4, name: "routine executions in sqlite", up: (db, ctx) => { migrateRoutineExecutions(db, ctx.dataDir); } },
  { version: 5, name: "persistent deadlines and model availability", up: (db) => {
    db.exec(PAIR_LIMITS_SCHEMA);
    db.exec(RUNTIME_SCHEMA);
  } },
  { version: 6, name: "runtime tables for upgraded databases", up: (db) => {
    db.exec(BASELINE_SCHEMA);
    db.exec(PAIR_LIMITS_SCHEMA);
    db.exec(RUNTIME_SCHEMA);
  } },
  { version: 7, name: "one-shot history recovery", up: db => {
    db.exec("CREATE TABLE pending_one_shots(version TEXT PRIMARY KEY, execution TEXT)");
  } },
  { version: 8, name: "checkpoint media", up: (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS turn_checkpoint_media(
      session_id TEXT NOT NULL REFERENCES turn_checkpoints(session_id) ON DELETE CASCADE,
      hash TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(session_id, hash))`);
  } },
  { version: 9, name: "persisted model media capabilities", up: (db) => {
    db.exec(MODEL_CAPABILITIES_SCHEMA);
  } },
  { version: 10, name: "first run state", up: (db) => {
    db.exec(`CREATE TABLE setup(finished_at TEXT NOT NULL);
      INSERT INTO setup SELECT max(created_at) FROM sessions HAVING count(*) > 0`);
  } },
  { version: 11, name: "published model context windows", up: (db) => {
    db.exec("ALTER TABLE model_capabilities ADD COLUMN context_window INTEGER");
  } },
  { version: 12, name: "open routine script failures", up: (db) => {
    db.exec("CREATE TABLE routine_script_failures(job TEXT PRIMARY KEY, version TEXT NOT NULL, woken INTEGER NOT NULL)");
  } },
];

function schemaVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined;
  const value = Number(row?.user_version ?? 0);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function hasTables(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get() as
    | { n: number }
    | undefined;
  return (row?.n ?? 0) > 0;
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** Copies the database with VACUUM INTO (safe while open) and keeps only the newest backups. */
function backupDatabase(db: DatabaseSync, dbFile: string, version: number): string {
  const dataDir = dirname(dbFile);
  const backupDir = join(dataDir, "backups");
  mkdirSync(backupDir, { recursive: true });
  const prefix = `${basename(dbFile, ".db")}-v${version}-`;
  let target = join(backupDir, `${prefix}${timestamp()}.db`);
  for (let suffix = 1; existsSync(target); suffix += 1) {
    target = join(backupDir, `${prefix}${timestamp()}-${suffix}.db`);
  }
  db.prepare("VACUUM INTO ?").run(target);
  const backups = readdirSync(backupDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".db"))
    .map((name) => ({ name, mtime: statSync(join(backupDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const stale of backups.slice(KEEP_BACKUPS)) {
    rmSync(join(backupDir, stale.name), { force: true });
  }
  return target;
}

export interface MigrationResult {
  from: number;
  to: number;
  applied: number[];
  backup: string | null;
}

/**
 * Brings the open database to the newest known schema version. Runs pending migrations in
 * order in one transaction. The copy taken beforehand stays under <dataDir>/backups.
 */
export function ensureMigrations(
  db: DatabaseSync,
  dbFile: string,
  migrations: readonly Migration[] = MIGRATIONS,
): MigrationResult {
  const from = schemaVersion(db);
  const ordered = migrations === MIGRATIONS ? migrations : [...migrations].sort((a, b) => a.version - b.version);
  const latestKnown = ordered[ordered.length - 1]?.version ?? 0;
  if (from > latestKnown) {
    throw new Error(
      `Database schema version ${from} is newer than this build supports (${latestKnown}). Update kou before using this data.`,
    );
  }
  if (from === latestKnown) return { from, to: from, applied: [], backup: null };
  const backup = from > 0 || hasTables(db) ? backupDatabase(db, dbFile, from) : null;
  const ctx: MigrationContext = { dataDir: dirname(dbFile), dbFile };
  // The supervisor needs the old schema even if migration succeeds but startup later fails.
  const marker = join(ctx.dataDir, "update", "pending.json");
  if (backup && basename(dbFile) === "kou.db" && existsSync(marker)) {
    const pending = JSON.parse(readFileSync(marker, "utf8")) as PendingUpdate;
    if (!pending.databaseBackup) {
      pending.databaseBackup = basename(backup);
      writeFileAtomicSync(marker, JSON.stringify(pending));
    }
  }
  const applied: number[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = schemaVersion(db);
    if (current > latestKnown) throw new Error("Database changed to an unsupported version during upgrade");
    for (const migration of ordered) {
      if (migration.version <= current) continue;
      if (!Number.isInteger(migration.version) || migration.version <= (applied.at(-1) ?? current)) {
        throw new Error(`Invalid migration version: ${String(migration.version)}`);
      }
      try {
        migration.up(db, ctx);
      } catch (err) {
        throw new Error(
          `Migration ${migration.version} (${migration.name}) failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      applied.push(migration.version);
    }
    db.exec(`PRAGMA user_version = ${latestKnown}; COMMIT`);
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // SQLite may already have rolled back the failed transaction.
    }
    throw error;
  }
  return { from, to: latestKnown, applied, backup };
}
