// Full-text session search: FTS5 (node:sqlite) with bm25. FTS5 ships in node:sqlite from Node
// 22.16, so there is no second code path to keep in sync.
import type { DatabaseSync } from "node:sqlite";
import { execFts5 } from "../storage/fts5.js";
import { withDb, migrateLegacy } from "./store.js";

interface SessionSearchResult {
  session: string;
  line: number;
  role: string;
  snippet: string;
}

function tokenize(keyword: string): string[] {
  return keyword
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((t) => t !== "");
}

function ensureFts(db: DatabaseSync): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS fts_state(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');`,
  );
  const existing = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='messages_fts'",
  ).get() as { sql: string } | undefined;
  if (existing !== undefined && !/content\s*=\s*'messages'/.test(existing.sql)) {
    db.exec("DROP TABLE messages_fts");
  }
  execFts5(
    db,
    `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
       content,
       content='messages',
       content_rowid='id',
       tokenize='unicode61 remove_diacritics 1'
     );
     CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
       INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
     END;
     CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
       INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
     END;
     CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content ON messages BEGIN
       INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
       INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
     END;`,
  );
  const marker = db.prepare("SELECT value FROM fts_state WHERE key = 'external_v1'").get() as
    | { value: string }
    | undefined;
  if (marker === undefined) {
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
    db.prepare("INSERT INTO fts_state(key, value) VALUES('external_v1', ?)").run(new Date().toISOString());
  }
}

function searchFts(db: DatabaseSync, keyword: string, limit: number, children: string[], sessionId?: string): SessionSearchResult[] | null {
  try {
    ensureFts(db);
  } catch {
    return null;
  }
  const tokens = tokenize(keyword);
  if (tokens.length === 0) return [];
  const query = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
  try {
    const rows = (sessionId === undefined
      ? db.prepare(
          `SELECT m.agent, m.id, m.role, snippet(messages_fts, 0, '', '', '...', 16) AS snip
           FROM messages_fts f
           JOIN messages m ON m.id = f.rowid
           WHERE messages_fts MATCH ? AND (m.agent NOT GLOB 'session-*' OR m.agent IN (SELECT value FROM json_each(?)))
           ORDER BY bm25(messages_fts)
           LIMIT ?`,
        ).all(query, JSON.stringify(children), limit)
      : db.prepare(
          `SELECT m.agent, m.id, m.role, snippet(messages_fts, 0, '', '', '...', 16) AS snip
           FROM messages_fts f
           JOIN messages m ON m.id = f.rowid
           WHERE messages_fts MATCH ? AND (m.agent = ? OR (m.agent GLOB 'session-*' AND m.agent IN (SELECT value FROM json_each(?))))
           ORDER BY bm25(messages_fts)
           LIMIT ?`,
        ).all(query, sessionId, JSON.stringify(children), limit)) as Array<{ agent: string; id: number; role: string; snip: string }>;
    return rows.map((r) => ({
      session: r.agent,
      line: r.id,
      role: r.role,
      snippet: r.snip,
    }));
  } catch {
    return null;
  }
}


export async function searchTranscript(
  dataDir: string,
  keyword: string,
  limit = 20,
  children: string[] = [],
  sessionId?: string,
): Promise<SessionSearchResult[]> {
  await migrateLegacy(dataDir);
  return withDb(dataDir, (db) => {
    // No LIKE/BM25 fallback: FTS5 is part of the supported Node, so the keyword lane is one code
    // path. An empty list is honest; a silently degraded ranking is not.
    return searchFts(db, keyword, limit, children, sessionId) ?? [];
  });
}
