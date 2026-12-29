import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { PushEvent } from "./queue.js";

export function eventFile(legacy: string): string {
  return legacy.endsWith(".json") ? legacy.slice(0, -5) + ".sqlite" : legacy + ".sqlite";
}

// The original file remains a backup. Only the first migration reads it.
function* logLines(file: string) {
  const fd = openSync(file, "r");
  const decoder = new TextDecoder();
  const buffer = Buffer.alloc(64 * 1024);
  let tail = "";
  try {
    for (;;) {
      const size = readSync(fd, buffer);
      if (!size) break;
      const lines = (tail + decoder.decode(buffer.subarray(0, size), { stream: true })).split("\n");
      tail = lines.pop()!;
      for (const line of lines) if (line.trim()) yield { line, final: false };
    }
    tail += decoder.decode();
    if (tail.trim()) yield { line: tail, final: true };
  } finally {
    closeSync(fd);
  }
}

function importLog(db: DatabaseSync, file?: string) {
  let epoch: string = randomUUID();
  let next = 1;
  if (file && existsSync(file)) {
    let first = true;
    for (const { line, final } of logLines(file)) {
      let row: PushEvent | { epoch: string; nextId?: number } | { events: PushEvent[]; nextId?: number };
      try {
        row = JSON.parse(line);
      } catch (error) {
        if (final && !first) break; // interrupted append
        if (!first) throw error;
        row = JSON.parse(readFileSync(file, "utf8"));
      }
      if ("events" in row && first) {
        for (const event of row.events) insertEvent(db, event);
        next = row.nextId ?? 1;
        break;
      }
      if ("epoch" in row && first) {
        if (!row.epoch) throw new Error("Invalid queue header");
        epoch = row.epoch;
        next = row.nextId ?? 1;
      } else if ("id" in row && Number.isSafeInteger(row.id)) {
        insertEvent(db, row);
      } else throw new Error("Invalid event");
      first = false;
    }
  }
  db.prepare("INSERT INTO metadata VALUES (?, max(?,coalesce((SELECT max(id)+1 FROM events),1)))").run(epoch, next);
}

function reference(e: PushEvent) {
  switch (e.kind) {
    case "reaction": return e.messageId;
    case "payment": return e.noticeId;
    case "notice": return e.params?.["payment"] ?? e.callId;
    case "question-done": return e.questionId;
    case "retry": return e.errorId;
    case "handoff-done": return e.handoffId;
    case "user": return e.deliveryHash ? "delivery:" + e.uploadId : e.uploadId;
    case "turn-status": return e.state === "started" ? e.sourceMessage : undefined;
    case "call-request":
    case "call": return e.callId;
    default: return e.callId;
  }
}

export function insertEvent(db: DatabaseSync, e: PushEvent) {
  const ref = reference(e);
  db.prepare("INSERT INTO events(id,session,kind,ref,body) VALUES(?,?,?,?,?)")
    .run(e.id, e.sessionId ?? "", e.kind, ref === undefined ? null : String(ref), JSON.stringify(e));
  let pending: string | undefined;
  if (e.kind === "turn-status" && ["started","failed","done"].includes(e.state)) pending = "turn:" + e.turnId;
  if (e.kind === "approval" || e.kind === "approval-done") pending = "approval:" + e.requestId;
  if (e.kind === "handoff" || e.kind === "handoff-done") pending = "handoff:" + e.handoffId;
  if (e.kind === "question") pending = "question:" + e.id;
  if (e.kind === "question-done") pending = "question:" + e.questionId;
  if (pending === undefined) return;
  if (e.kind.endsWith("-done") || (e.kind === "turn-status" && e.state !== "started")) {
    db.prepare("DELETE FROM pending WHERE key=?").run(pending);
  } else db.prepare("INSERT OR REPLACE INTO pending VALUES(?,?)").run(pending,e.id);
}

export function query(db: DatabaseSync, sql: string, ...args: SQLInputValue[]): PushEvent[] {
  return db.prepare(sql).all(...args).map(row => JSON.parse(String(row.body)) as PushEvent);
}

export class EventStore {
  private readonly memory?: DatabaseSync;
  private readonly path?: string;

  constructor(file?: string) {
    if (file) {
      mkdirSync(dirname(file), { recursive: true });
      this.path = eventFile(file);
    } else this.memory = new DatabaseSync(":memory:");
    this.write(db => {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 1) return;
      if (version !== 0) throw new Error("Unsupported event store version");
      db.exec(`
        CREATE TABLE metadata(epoch TEXT NOT NULL, next INTEGER NOT NULL);
        CREATE TABLE events(id INTEGER PRIMARY KEY, session TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT, body TEXT NOT NULL);
        CREATE INDEX by_session ON events(session,id);
        CREATE INDEX by_time ON events(session,json_extract(body,'$.at'),id);
        CREATE INDEX by_reference ON events(kind,ref,id);
        CREATE INDEX by_kind ON events(session,kind,id);
        CREATE TABLE pending(key TEXT PRIMARY KEY, id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE);
      `);
      importLog(db,file);
      db.exec("PRAGMA user_version=1");
    });
  }

  read<T>(fn: (db: DatabaseSync) => T): T {
    if (this.memory) return fn(this.memory);
    const db = new DatabaseSync(this.path!);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      return fn(db);
    } finally { db.close(); }
  }

  write<T>(fn: (db: DatabaseSync) => T): T {
    return this.read(db => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  search<T>(session: string, defaultId: string, id: number | undefined, limit: number,
    match: (event: PushEvent) => T | undefined): T[] {
    const scope = sessionScope(session, defaultId);
    return this.read(db => {
      const page = "SELECT body,json_extract(body,'$.at') AS at,id FROM events INDEXED BY by_time WHERE session=?";
      const sql = id === undefined
        ? `${page} UNION ALL ${page} ORDER BY at DESC, id DESC`
        : "SELECT body FROM events WHERE session IN (?,?) AND id=?";
      const args = id === undefined ? scope : [...scope,id];
      const rows: T[] = [];
      for (const record of db.prepare(sql).iterate(...args)) {
        const event = JSON.parse(String(record.body)) as PushEvent;
        const row = match(event);
        if (!row) continue;
        const reaction = related(db,event,scope);
        rows.push(reaction?.kind === "reaction" ? { ...row, reaction: reaction.emoji } : row);
        if (rows.length >= limit) break;
      }
      return rows.reverse();
    });
  }

  pending(): PushEvent[] {
    return this.read(db => query(db, "SELECT body FROM events WHERE id IN (SELECT id FROM pending) ORDER BY id"));
  }
}

export function sessionScope(session: string, defaultId: string): [string, string | null] {
  return [session, session === defaultId ? "" : null];
}

export function related(db: DatabaseSync, event: PushEvent, scope: [string, string | null]): PushEvent | undefined {
  const kind = event.kind === "question" ? "question-done" : event.kind === "handoff" ? "handoff-done" :
    event.kind === "message" || event.kind === "user" ? "reaction" : event.kind === "notice" && event.code === "vault.card" ? "payment" : undefined;
  if (!kind) return undefined;
  const key = event.kind === "handoff" ? event.handoffId : event.id;
  return query(db, "SELECT body FROM events WHERE kind=? AND ref=? AND session IN (?,?) ORDER BY id DESC LIMIT 1",
    kind, String(key), ...scope)[0];
}
