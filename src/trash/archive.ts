// The database side of a deleted chat: its rows live in trash/<id>/archive.sqlite, outside every
// query of the live databases, until the chat is restored or purged.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { withDb } from "../storage/database.js";

export interface ArchiveInfo {
  id: string;
  name: string;
  deletedAt: number;
  restoring: boolean;
  settled: boolean;
}

export type ItemKind = "routine" | "todo";

/** Work in flight (checkpoints, pending results) is discarded, never archived. */
const CHAT_TABLES = [
  ["messages", "agent"], ["meta", "agent"], ["summaries", "agent"], ["notices", "agent"],
  ["review_progress", "session"], ["review_pending", "session"],
] as const;

export const trashDir = (dataDir: string): string => join(dataDir, "trash");
export const chatDir = (dataDir: string, id: string): string => join(trashDir(dataDir), id);
export const archiveFile = (dataDir: string, id: string): string => join(chatDir(dataDir, id), "archive.sqlite");
const eventsFile = (dataDir: string): string => join(dataDir, "push", "queue.sqlite");

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function attached<T>(db: DatabaseSync, file: string, fn: () => T): T {
  db.prepare("ATTACH ? AS other").run(file);
  try {
    return fn();
  } finally {
    db.exec("DETACH other");
  }
}

/** Copies by column name, so an archive outlives columns added or dropped by a later version. */
function copyRows(db: DatabaseSync, from: string, to: string, where = "", ...args: SQLInputValue[]): void {
  const columns = (target: string): string[] => {
    const [schema, table] = target.split(".") as [string, string];
    return db.prepare("SELECT name FROM pragma_table_info(?, ?)").all(table, schema).map((row) => String(row["name"]));
  };
  const known = new Set(columns(to));
  const shared = columns(from).filter((name) => known.has(name)).map((name) => `"${name}"`).join(",");
  if (shared !== "") db.prepare(`INSERT OR IGNORE INTO ${to}(${shared}) SELECT ${shared} FROM ${from} ${where}`).run(...args);
}

/** The archive appears under its final name only when it is complete. */
export function writeArchive(db: DatabaseSync, dataDir: string, id: string, deletedAt: number): void {
  const dir = chatDir(dataDir, id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const partial = join(dir, "archive.tmp");
  attached(db, partial, () => transaction(db, () => {
    db.exec(`CREATE TABLE other.info(deleted_at INTEGER NOT NULL, restoring INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE other.items(kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE other.push_events(id INTEGER PRIMARY KEY, session TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT, body TEXT NOT NULL)`);
    db.prepare("INSERT INTO other.info(deleted_at) VALUES(?)").run(deletedAt);
    for (const [table, column] of [["sessions", "id"], ...CHAT_TABLES]) {
      db.exec(`CREATE TABLE other.${table} AS SELECT * FROM main.${table} WHERE 0`);
      copyRows(db, `main.${table}`, `other.${table}`, `WHERE ${column}=?`, id);
    }
  }));
  renameSync(partial, archiveFile(dataDir, id));
}

export function withArchive<T>(dataDir: string, id: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(archiveFile(dataDir, id));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally {
    db.close();
  }
}

export function readInfo(dataDir: string, id: string): ArchiveInfo {
  return withArchive(dataDir, id, (db) => {
    const row = db.prepare("SELECT info.*, sessions.name FROM info, sessions").get();
    if (row === undefined) throw new Error("empty archive");
    return {
      id, name: String(row["name"]), deletedAt: Number(row["deleted_at"]),
      restoring: row["restoring"] === 1, settled: row["settled"] === 1,
    };
  });
}

export function markArchive(dataDir: string, id: string, state: "restoring" | "settled"): void {
  withArchive(dataDir, id, (db) => db.exec(`UPDATE info SET ${state}=1`));
}

export function saveItems(dataDir: string, id: string, kind: ItemKind, items: ReadonlyArray<{ id: string; body: unknown }>): void {
  withArchive(dataDir, id, (db) => transaction(db, () => {
    const insert = db.prepare("INSERT OR REPLACE INTO items VALUES(?,?,?)");
    for (const item of items) insert.run(kind, item.id, JSON.stringify(item.body));
  }));
}

export function readItems<T>(dataDir: string, id: string, kind: ItemKind): T[] {
  return withArchive(dataDir, id, (db) =>
    db.prepare("SELECT body FROM items WHERE kind=? ORDER BY rowid").all(kind).map((row) => JSON.parse(String(row["body"])) as T));
}

/** Older events carry no session and belong to the default chat; an unanswered one stays with the next default. */
export function claimDefaultEvents(dataDir: string, id: string): void {
  if (!existsSync(eventsFile(dataDir))) return;
  const db = new DatabaseSync(eventsFile(dataDir));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(`UPDATE events SET session=?, body=json_set(body,'$.sessionId',?)
      WHERE session='' AND kind<>'sessions-changed' AND id NOT IN (SELECT id FROM pending)`).run(id, id);
  } finally {
    db.close();
  }
}

/** Copies first and deletes after, so repeating it after a crash loses nothing. */
export function takeEvents(dataDir: string, id: string): void {
  if (!existsSync(eventsFile(dataDir))) return;
  withArchive(dataDir, id, (db) => attached(db, eventsFile(dataDir), () => {
    transaction(db, () => copyRows(db, "other.events", "main.push_events", "WHERE session=?", id));
    db.prepare("DELETE FROM other.events WHERE session=? AND id IN (SELECT id FROM main.push_events)").run(id);
  }));
}

export function hasLiveEvents(dataDir: string, id: string): boolean {
  if (!existsSync(eventsFile(dataDir))) return false;
  const db = new DatabaseSync(eventsFile(dataDir), { readOnly: true });
  try {
    return db.prepare("SELECT 1 FROM events WHERE session=? LIMIT 1").get(id) !== undefined;
  } finally {
    db.close();
  }
}

export function returnEvents(dataDir: string, id: string): void {
  if (!existsSync(eventsFile(dataDir))) return;
  withArchive(dataDir, id, (db) => attached(db, eventsFile(dataDir), () =>
    transaction(db, () => copyRows(db, "main.push_events", "other.events"))));
}

/** Puts the chat back, never as the default one and under a free name. */
export function returnChat(dataDir: string, id: string, profileExists: (profile: string) => boolean): void {
  withDb(dataDir, (db) => attached(db, archiveFile(dataDir, id), () => transaction(db, () => {
    if (db.prepare("SELECT 1 FROM main.sessions WHERE id=?").get(id)) return;
    const saved = db.prepare("SELECT name, model_profile FROM other.sessions").get()!;
    const taken = new Set(db.prepare("SELECT name FROM main.sessions").all().map((row) => String(row["name"]).toLocaleLowerCase()));
    const base = String(saved["name"]);
    let name = base;
    for (let copy = 2; taken.has(name.toLocaleLowerCase()); copy += 1) name = `${base.slice(0, 54).trim()} (${copy})`;
    const profile = String(saved["model_profile"]);
    copyRows(db, "other.sessions", "main.sessions");
    db.prepare("UPDATE main.sessions SET name=?, is_default=0, model_profile=? WHERE id=?")
      .run(name, profile !== "" && profileExists(profile) ? profile : "", id);
    for (const [table] of CHAT_TABLES) copyRows(db, `other.${table}`, `main.${table}`);
  })));
}

const STAMP = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{16,32}/g;

/** Managed files start with a random stamp, which is what any text that mentions one repeats. */
export function stampsIn(text: string): string[] {
  return text.match(STAMP) ?? [];
}

const EVENT_STAMPS = "SELECT body AS text FROM %s WHERE %w (instr(body,'inbox') OR kind='call')";
const MESSAGE_STAMPS = "SELECT content || ' ' || coalesce(raw,'') AS text FROM messages WHERE %w (instr(content,'inbox') OR instr(raw,'inbox'))";

function collect(db: DatabaseSync, into: Set<string>, sql: string, ...args: SQLInputValue[]): void {
  for (const row of db.prepare(sql).iterate(...args)) for (const stamp of stampsIn(String(row["text"]))) into.add(stamp);
}

export function archivedStamps(dataDir: string, id: string): Set<string> {
  const stamps = new Set<string>();
  withArchive(dataDir, id, (db) => {
    collect(db, stamps, EVENT_STAMPS.replace("%s", "push_events").replace("%w", ""));
    collect(db, stamps, MESSAGE_STAMPS.replace("%w", ""));
  });
  return stamps;
}

/** Files that another chat, a saved record, a to-do or a routine still mentions. */
export function liveStamps(dataDir: string, jsonFiles: readonly string[]): Set<string> {
  const stamps = new Set<string>();
  withDb(dataDir, (db) => {
    collect(db, stamps, MESSAGE_STAMPS.replace("%w", "agent IN (SELECT id FROM sessions) AND"));
    collect(db, stamps, "SELECT content || ' ' || context AS text FROM records WHERE instr(content,'inbox') OR instr(context,'inbox')");
  });
  if (existsSync(eventsFile(dataDir))) {
    const db = new DatabaseSync(eventsFile(dataDir), { readOnly: true });
    try {
      collect(db, stamps, EVENT_STAMPS.replace("%s", "events").replace("%w", ""));
    } finally {
      db.close();
    }
  }
  for (const file of jsonFiles) {
    if (existsSync(file)) for (const stamp of stampsIn(readFileSync(file, "utf8"))) stamps.add(stamp);
  }
  return stamps;
}
