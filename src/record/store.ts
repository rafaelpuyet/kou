import type { DatabaseSync } from "node:sqlite";
import { loadTodoItems } from "../tools/todo/todo-store.js";
import {
  MAX_TEXT,
  MAX_TITLE,
  SELECT_RECORD,
  cleanIdentifier,
  cleanName,
  cleanTags,
  findRecordRow,
  nowISO,
  parseRecordRef,
  recordFromRow,
  recordRef,
  recordTags,
  resolveSet,
  setFromRow,
  tagsOf,
  validateTags,
  withDb,
  type RecordDetail,
  type RecordRow,
  type RecordSet,
  type RecordSummary,
  type SaveRecordInput,
  type SaveSetInput,
  type SearchRecordsInput,
  type SetRow,
} from "./db.js";

export type {
  RecordDetail,
  RecordItem,
  RecordLink,
  RecordSet,
  RecordSummary,
  RecordTodo,
  SaveRecordInput,
  SaveSetInput,
  SearchRecordsInput,
} from "./db.js";
export { parseRecordRef, recordRef } from "./db.js";

export async function saveSet(dataDir: string, input: SaveSetInput): Promise<RecordSet> {
  const name = cleanName(input.name, "set name");
  return withDb(dataDir, (db) => {
    db.exec("BEGIN");
    try {
      const now = nowISO();
      const existing = db.prepare("SELECT * FROM sets WHERE name = ? COLLATE NOCASE").get(name) as unknown as SetRow | undefined;
      let id: number;
      if (existing === undefined) {
        const result = db.prepare(
          "INSERT INTO sets(name, description, created_at, updated_at) VALUES(?, ?, ?, ?)",
        ).run(name, input.description?.trim() ?? "", now, now);
        id = Number(result.lastInsertRowid);
      } else {
        id = existing.id;
        const description = input.description === undefined ? existing.description : input.description.trim();
        db.prepare("UPDATE sets SET description = ?, updated_at = ? WHERE id = ?").run(description, now, id);
      }
      if (input.tags !== undefined) {
        const next = cleanTags(input.tags);
        const current = tagsOf(db, id);
        const removed = current.filter((tag) => !next.some((value) => value.toLowerCase() === tag.toLowerCase()));
        for (const tag of removed) {
          const used = db.prepare(
            "SELECT 1 AS ok FROM record_tags rt JOIN records r ON r.id = rt.record_id WHERE r.set_id = ? AND rt.tag = ? COLLATE NOCASE",
          ).get(id, tag);
          if (used !== undefined) throw new Error(`tag "${tag}" is in use by a record in this set`);
        }
        db.prepare("DELETE FROM set_tags WHERE set_id = ?").run(id);
        const insert = db.prepare("INSERT INTO set_tags(set_id, tag) VALUES(?, ?)");
        for (const tag of next) insert.run(id, tag);
      }
      const saved = setFromRow(db, db.prepare("SELECT * FROM sets WHERE id = ?").get(id) as unknown as SetRow);
      db.exec("COMMIT");
      return saved;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

export async function listSets(dataDir: string): Promise<RecordSet[]> {
  return withDb(dataDir, (db) => {
    const rows = db.prepare("SELECT * FROM sets ORDER BY name COLLATE NOCASE").all() as unknown as SetRow[];
    return rows.map((row) => setFromRow(db, row));
  });
}

export async function getSet(dataDir: string, name: string): Promise<RecordSet | undefined> {
  return withDb(dataDir, (db) => {
    const row = db.prepare("SELECT * FROM sets WHERE name = ? COLLATE NOCASE").get(name.trim()) as unknown as SetRow | undefined;
    return row === undefined ? undefined : setFromRow(db, row);
  });
}

export async function saveRecord(dataDir: string, input: SaveRecordInput): Promise<RecordDetail> {
  return withDb(dataDir, (db) => {
    const now = nowISO();
    let row: RecordRow;
    if (input.ref === undefined) {
      if (input.set === undefined || input.identifier === undefined) {
        throw new Error("creating a record needs set and identifier");
      }
      if (input.title === undefined || input.title.trim() === "") throw new Error("creating a record needs a title");
      if (input.title.length > MAX_TITLE) throw new Error("title is too long");
      const set = resolveSet(db, input.set);
      const identifier = cleanIdentifier(input.identifier);
      const tags = input.tags === undefined ? undefined : validateTags(db, set.id, input.tags);
      const duplicate = db.prepare(
        `${SELECT_RECORD} WHERE r.identifier = ? COLLATE NOCASE`,
      ).get(identifier) as RecordRow | undefined;
      if (duplicate !== undefined) {
        throw new Error(`identifier "${identifier}" already belongs to ${duplicate.set}/${duplicate.identifier}`);
      }
      const later = now;
      const result = db.prepare(
        `INSERT INTO records(set_id, identifier, platform, title, content, context, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        set.id,
        identifier,
        input.platform?.trim() ?? "",
        input.title.trim(),
        input.content ?? "",
        input.context ?? "",
        later,
        later,
      );
      row = db.prepare(`${SELECT_RECORD} WHERE r.id = ?`).get(Number(result.lastInsertRowid)) as unknown as RecordRow;
      if (tags !== undefined) {
        const insert = db.prepare("INSERT INTO record_tags(record_id, tag) VALUES(?, ?)");
        for (const tag of tags) insert.run(row.id, tag);
      }
    } else {
      const current = findRecordRow(db, input.ref);
      if (current === undefined) throw new Error(`record not found: ${input.ref}`);
      if (input.expectedUpdatedAt !== undefined && current.updated_at !== input.expectedUpdatedAt) {
        throw new Error("Read the record again. It changed since the supplied updatedAt.");
      }
      let setId = current.set_id;
      if (input.set !== undefined && input.set.trim().toLowerCase() !== current.set.toLowerCase()) {
        const target = resolveSet(db, input.set);
        const tags = input.tags === undefined ? recordTags(db, current.id) : input.tags;
        validateTags(db, target.id, tags);
        setId = target.id;
      }
      if (input.identifier !== undefined && input.identifier.trim().toLowerCase() !== current.identifier.toLowerCase()) {
        throw new Error("a record cannot change its identifier; create one with the correct key, link it, and mark this one with a tag");
      }
      const title = input.title === undefined ? current.title : input.title.trim();
      if (title === "") throw new Error("title cannot be empty");
      if (title.length > MAX_TITLE) throw new Error("title is too long");
      for (const value of [input.content, input.context]) {
        if (value !== undefined && value.length > MAX_TEXT) throw new Error("content or context is too long");
      }
      if (input.tags !== undefined) validateTags(db, setId, input.tags);
      const previous = Date.parse(current.updated_at);
      const stamp = Date.parse(now) <= previous ? new Date(previous + 1).toISOString() : now;
      db.exec("BEGIN");
      try {
        db.prepare(
          `UPDATE records SET set_id = ?, title = ?, platform = ?, content = ?, context = ?, updated_at = ? WHERE id = ?`,
        ).run(
          setId,
          title,
          input.platform === undefined ? current.platform : input.platform.trim(),
          input.content === undefined ? current.content : input.content,
          input.context === undefined ? current.context : input.context,
          stamp,
          current.id,
        );
        if (input.tags !== undefined) {
          db.prepare("DELETE FROM record_tags WHERE record_id = ?").run(current.id);
          const insert = db.prepare("INSERT INTO record_tags(record_id, tag) VALUES(?, ?)");
          for (const tag of cleanTags(input.tags)) insert.run(current.id, tag);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      row = db.prepare(`${SELECT_RECORD} WHERE r.id = ?`).get(current.id) as unknown as RecordRow;
    }
    return detailFromRow(db, row);
  });
}

function detailFromRow(db: DatabaseSync, row: RecordRow, withLinks = true): RecordDetail {
  const base = recordFromRow(db, row);
  if (!withLinks) return { ...base, links: [], todos: [] };
  const links = db.prepare(`
    SELECT r.*, s.name AS "set", l.type,
           CASE WHEN l.from_id = ? THEN 'to' ELSE 'from' END AS direction
    FROM record_links l
    JOIN records r ON r.id = CASE WHEN l.from_id = ? THEN l.to_id ELSE l.from_id END
    JOIN sets s ON s.id = r.set_id
    WHERE l.from_id = ? OR l.to_id = ?
    ORDER BY s.name COLLATE NOCASE, r.identifier COLLATE NOCASE
  `).all(row.id, row.id, row.id, row.id) as unknown as Array<RecordRow & { type: string; direction: "from" | "to" }>;
  return {
    ...base,
    links: links.map((link) => ({
      type: link.type,
      direction: link.direction,
      record: recordFromRow(db, link),
    })),
    todos: [],
  };
}

/** Resolves stored todo references by the globally unique identifier, following records moved to another set. */
export async function resolveTodoRecordRefs(dataDir: string, refs: readonly string[]): Promise<Map<string, string>> {
  const identifiers = new Map<string, string>();
  for (const ref of refs) {
    if (identifiers.has(ref)) continue;
    try {
      identifiers.set(ref, parseRecordRef(ref).identifier);
    } catch {
      identifiers.set(ref, "");
    }
  }
  if (identifiers.size === 0) return new Map();
  return withDb(dataDir, (db) => {
    const resolved = new Map<string, string>();
    const find = db.prepare(`
      SELECT s.name AS "set", r.identifier
      FROM records r JOIN sets s ON s.id = r.set_id
      WHERE r.identifier = ? COLLATE NOCASE
    `);
    for (const [ref, identifier] of identifiers) {
      const row = identifier === "" ? undefined : find.get(identifier) as { set: string; identifier: string } | undefined;
      resolved.set(ref, row === undefined ? ref : recordRef(row.set, row.identifier));
    }
    return resolved;
  });
}

/** SQLite NOCASE folds ASCII letters only. */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

function todoPointsAtRecord(ref: string, identifier: string): boolean {
  try {
    return asciiLower(parseRecordRef(ref).identifier) === asciiLower(identifier);
  } catch {
    return false;
  }
}

/** A record with its neighbors and the todos that point at it. */
export async function getRecord(
  dataDir: string,
  ref: string,
  opts: { withLinks?: boolean; withTodos?: boolean } = {},
): Promise<RecordDetail | undefined> {
  const record = withDb(dataDir, (db) => {
    const row = findRecordRow(db, ref);
    return row === undefined ? undefined : detailFromRow(db, row, opts.withLinks !== false);
  });
  if (record === undefined || opts.withTodos === false) return record;
  const store = await loadTodoItems(dataDir);
  const todos = store.items
    .filter((item) => item.record !== undefined && todoPointsAtRecord(item.record, record.identifier))
    .map((item) => ({
      id: item.id,
      title: item.title,
      ...(item.content !== undefined ? { content: item.content } : {}),
      ...(item.context !== undefined ? { context: item.context } : {}),
      ...(item.due !== undefined ? { due: item.due } : {}),
      updatedAt: item.updatedAt,
    }));
  return { ...record, todos };
}

export async function searchRecords(dataDir: string, input: SearchRecordsInput): Promise<{ total: number; records: RecordSummary[] }> {
  return withDb(dataDir, (db) => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (input.set !== undefined && input.set.trim() !== "") {
      clauses.push("s.name = ? COLLATE NOCASE");
      params.push(input.set.trim());
    }
    if (input.tag !== undefined && input.tag.trim() !== "") {
      clauses.push("EXISTS (SELECT 1 FROM record_tags rt WHERE rt.record_id = r.id AND rt.tag = ? COLLATE NOCASE)");
      params.push(input.tag.trim());
    }
    if (input.q !== undefined && input.q.trim() !== "") {
      const like = `%${input.q.trim().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      clauses.push("(r.title LIKE ? ESCAPE '\\' OR r.content LIKE ? ESCAPE '\\' OR r.context LIKE ? ESCAPE '\\' OR r.identifier LIKE ? ESCAPE '\\')");
      params.push(like, like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(1, input.limit ?? 20), 50);
    const offset = Math.max(0, input.offset ?? 0);
    const total = (db.prepare(`
      SELECT COUNT(*) AS n
      FROM records r JOIN sets s ON s.id = r.set_id
      ${where}
    `).get(...(params as never[])) as unknown as { n: number }).n;
    const rows = db.prepare(`
      SELECT r.id, s.name AS "set", r.identifier, r.title, r.updated_at
      FROM records r JOIN sets s ON s.id = r.set_id
      ${where}
      ORDER BY r.updated_at DESC, r.id DESC
      LIMIT ? OFFSET ?
    `).all(...(params as never[]), limit, offset) as Array<{
      id: number; set: string; identifier: string; title: string; updated_at: string;
    }>;
    return { total, records: rows.map((row) => ({
      ref: recordRef(row.set, row.identifier),
      set: row.set,
      title: row.title,
      tags: recordTags(db, row.id),
      updatedAt: row.updated_at,
    })) };
  });
}

export async function linkRecords(dataDir: string, from: string, to: string, type: string): Promise<void> {
  return withDb(dataDir, (db) => {
    const source = findRecordRow(db, from);
    const target = findRecordRow(db, to);
    if (source === undefined) throw new Error(`record not found: ${from}`);
    if (target === undefined) throw new Error(`record not found: ${to}`);
    if (source.id === target.id) throw new Error("a record cannot link to itself");
    const label = type.trim();
    if (label === "") throw new Error("a link needs a type");
    if (label.includes("/")) throw new Error('a link type cannot contain "/"');
    if (label.length > 60) throw new Error("link type is too long");
    db.prepare("INSERT OR IGNORE INTO record_links(from_id, to_id, type, created_at) VALUES(?, ?, ?, ?)")
      .run(source.id, target.id, label, nowISO());
  });
}

export async function unlinkRecords(dataDir: string, from: string, to: string, type: string): Promise<boolean> {
  return withDb(dataDir, (db) => {
    const source = findRecordRow(db, from);
    const target = findRecordRow(db, to);
    if (source === undefined || target === undefined) return false;
    const result = db.prepare("DELETE FROM record_links WHERE from_id = ? AND to_id = ? AND type = ? COLLATE NOCASE")
      .run(source.id, target.id, type.trim());
    return result.changes !== 0;
  });
}
