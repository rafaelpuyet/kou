import {
  assertSegment,
  defaultMeta,
  insertMessages,
  isDeletedChat,
  migrateLegacy,
  normalizeMeta,
  withDb,
  type SessionMeta,
  type TranscriptMessage,
  type TranscriptRole,
} from "./store-core.js";

export { migrateLegacy, withDb } from "./store-core.js";
export type { TranscriptMessage } from "./store-core.js";
export { listPendingSubagentResults, recordPendingSubagentResult, removePendingSubagentResult } from "./pending-results.js";
export type { PendingSubagentResult } from "./pending-results.js";

export async function appendMessages(
  dataDir: string,
  agentId: string,
  messages: TranscriptMessage[],
): Promise<number> {
  if (messages.length === 0) return 0;
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  withDb(dataDir, (db) => {
    db.exec("BEGIN");
    try {
      insertMessages(db, agentId, messages);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
  return messages.length;
}

/** Messages AFTER `from` (the pending window). A turn only ever needs this slice:
 * reading the whole transcript per turn is O(session) and grows forever. */
export async function loadTranscriptFrom(
  dataDir: string,
  agentId: string,
  from: number,
  journal?: true | { start: Date; end: Date },
): Promise<TranscriptMessage[]> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  const offset = Number.isFinite(from) && from > 0 ? Math.floor(from) : 0;
  return withDb(dataDir, (db) => {
    const range = typeof journal === "object" ? [journal.start.toISOString(), journal.end.toISOString()] : [];
    const rows = db
      .prepare(
        `SELECT id, role, content, name, at, raw FROM messages WHERE agent = ?${range.length ? " AND at >= ? AND at < ?" : ""} ORDER BY id LIMIT -1 OFFSET ?`,
      )
      .all(agentId, ...range, offset) as Array<{ id: number; role: string; content: string; name: string | null; at: string; raw: string | null }>;
    return rows.map((f) => ({
      ...(journal ? { journalSource: { agent: agentId, id: f.id } } : {}),
      role: f.role as TranscriptRole,
      content: f.content,
      ...(f.name !== null ? { name: f.name } : {}),
      ...(f.at !== "" ? { at: f.at } : {}),
      ...(f.raw !== null ? { raw: f.raw } : {}),
    }));
  });
}

export async function loadTranscript(
  dataDir: string,
  agentId: string,
): Promise<TranscriptMessage[]> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  return withDb(dataDir, (db) => {
    const rows = db.prepare(
      "SELECT role, content, name, at, raw FROM messages WHERE agent = ? ORDER BY id",
    ).all(agentId) as Array<{ role: string; content: string; name: string | null; at: string; raw: string | null }>;
    return rows.map((f) => ({
      role: f.role as TranscriptRole,
      content: f.content,
      ...(f.name !== null ? { name: f.name } : {}),
      ...(f.at !== "" ? { at: f.at } : {}),
      ...(f.raw !== null ? { raw: f.raw } : {}),
    }));
  });
}

type MetaRow = { cursor: number };

function rowToMeta(row: MetaRow | undefined): SessionMeta | null {
  if (!row) return null;
  return normalizeMeta({ cursor: row.cursor });
}

export async function getOrCreateMeta(
  dataDir: string,
  agentId: string,
): Promise<SessionMeta> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  return withDb(dataDir, (db) => {
    db.prepare("INSERT INTO meta(agent) VALUES(?) ON CONFLICT(agent) DO NOTHING").run(agentId);
    const row = db.prepare("SELECT cursor FROM meta WHERE agent = ?").get(agentId) as MetaRow;
    return rowToMeta(row) ?? defaultMeta();
  });
}

/** Persists the messages of one finished turn; compaction advances the cursor. */
export async function recordTurn(
  dataDir: string,
  agentId: string,
  messages: TranscriptMessage[],
): Promise<void> {
  if (messages.length === 0) return;
  await appendMessages(dataDir, agentId, messages);
}

/** Keeps the exact message the model received for a stored user row, so later turns replay it. */
export async function saveSentUserMessage(
  dataDir: string,
  agentId: string,
  content: string,
  raw: string,
): Promise<void> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  withDb(dataDir, (db) => {
    db.prepare(
      `UPDATE messages SET raw = ? WHERE id =
        (SELECT MAX(id) FROM messages WHERE agent = ? AND role = 'user' AND content = ?)`,
    ).run(raw, agentId, content);
  });
}

/** One transaction: a crash between the writes used to leave the new body with the old cursor.
 * MAX with the stored value, so a later compaction can never rewind the cursor. */
export async function saveSummary(
  dataDir: string,
  agentId: string,
  body: string,
  cursorTo: number,
  opts?: { signal?: AbortSignal },
): Promise<void> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  opts?.signal?.throwIfAborted();
  withDb(dataDir, (db) => {
    if (isDeletedChat(db, agentId)) return;
    db.exec("BEGIN");
    try {
      db.prepare(
        "INSERT INTO summaries(agent, body) VALUES(?, ?) ON CONFLICT(agent) DO UPDATE SET body = excluded.body",
      ).run(agentId, body);
      db.prepare(
        "INSERT INTO meta(agent, cursor) VALUES(?, ?) " +
          "ON CONFLICT(agent) DO UPDATE SET cursor = MAX(meta.cursor, excluded.cursor)",
      ).run(agentId, cursorTo);
      db.exec("COMMIT");
    } catch (e: unknown) {
      db.exec("ROLLBACK");
      throw e;
    }
  });
}

export async function loadSummaryBody(dataDir: string, agentId: string, ): Promise<string> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  return withDb(dataDir, (db) => {
    const row = db.prepare("SELECT body FROM summaries WHERE agent = ?").get(agentId) as
      | { body: string }
      | undefined;
    return row?.body ?? "";
  });
}

/** Append event to events table. */
export async function appendEvent(dataDir: string, kind: string, detail: string, ): Promise<void> {
  await migrateLegacy(dataDir);
  withDb(dataDir, (db) => {
    db.prepare("INSERT INTO events(ts, kind, detail) VALUES(?, ?, ?)").run(
      new Date().toISOString(),
      kind,
      detail,
    );
  });
}

/** Records a product notice sent outside a turn: the next gap is measured from the last contact
 * of any kind, so without this the notice left no trace and the gap fell back to the turn. */
export async function recordNotice(
  dataDir: string,
  agentId: string,
  text: string,
): Promise<void> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  withDb(dataDir, (db) => {
    if (isDeletedChat(db, agentId)) return;
    db.prepare("INSERT INTO notices(agent, at, text) VALUES(?, ?, ?)").run(
      agentId,
      new Date().toISOString(),
      text.slice(0, 2000),
    );
  });
}

/** Time of the last delivered notice for a conversation (undefined = none). */
export async function lastNoticeAt(
  dataDir: string,
  agentId: string,
): Promise<string | undefined> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  return withDb(dataDir, (db) => {
    const row = db.prepare("SELECT at FROM notices WHERE agent = ? ORDER BY id DESC LIMIT 1").get(agentId) as
      | { at: string }
      | undefined;
    return row?.at;
  });
}
