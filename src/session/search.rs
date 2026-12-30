//! Full-text search over transcripts using SQLite FTS5 and bm25 ranking.
use std::path::Path;

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::store::SessionStore;
use super::types::{SessionError, now_iso};
use crate::storage::open_db;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionSearchResult {
    pub session: String,
    pub line: i64,
    pub role: String,
    pub snippet: String,
}

fn tokenize(keyword: &str) -> Vec<String> {
    keyword
        .to_lowercase()
        .split_whitespace()
        .map(|token| {
            token
                .trim_matches(|c: char| !c.is_alphanumeric())
                .to_owned()
        })
        .filter(|token| !token.is_empty())
        .collect()
}

fn has_external_content(sql: &str) -> bool {
    let compact: String = sql
        .chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect();
    compact.contains("content='messages'")
}

fn ensure_fts(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS fts_state(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');",
    )?;
    let existing: Option<String> = db
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(sql) = existing
        && !has_external_content(&sql)
    {
        db.execute_batch("DROP TABLE messages_fts;")?;
    }
    db.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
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
         END;",
    )?;
    let marker: Option<String> = db
        .query_row(
            "SELECT value FROM fts_state WHERE key = 'external_v1'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if marker.is_none() {
        db.execute_batch("INSERT INTO messages_fts(messages_fts) VALUES('rebuild');")?;
        db.execute(
            "INSERT INTO fts_state(key, value) VALUES ('external_v1', ?1)",
            [now_iso()],
        )?;
    }
    Ok(())
}

fn search_fts(
    db: &Connection,
    keyword: &str,
    limit: usize,
    agents: Option<&[String]>,
) -> Option<Vec<SessionSearchResult>> {
    ensure_fts(db).ok()?;
    let tokens = tokenize(keyword);
    if tokens.is_empty() {
        return Some(Vec::new());
    }
    let query = tokens
        .iter()
        .map(|token| format!("\"{}\"", token.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ");
    let limit = i64::try_from(limit).unwrap_or(i64::MAX);
    let query_rows = |sql: &str,
                      values: &[&dyn rusqlite::ToSql]|
     -> rusqlite::Result<Vec<SessionSearchResult>> {
        let mut statement = db.prepare(sql)?;
        let rows = statement.query_map(values, |row| {
            Ok(SessionSearchResult {
                session: row.get(0)?,
                line: row.get(1)?,
                role: row.get(2)?,
                snippet: row.get(3)?,
            })
        })?;
        rows.collect()
    };
    let query_ref: &str = query.as_str();
    let results = match agents {
        None => {
            let sql =
                "SELECT m.agent, m.id, m.role, snippet(messages_fts, 0, '', '', '...', 16) AS snip
                       FROM messages_fts f
                       JOIN messages m ON m.id = f.rowid
                       WHERE messages_fts MATCH ?1 AND m.agent NOT GLOB 'session-*'
                       ORDER BY bm25(messages_fts)
                       LIMIT ?2";
            let values: [&dyn rusqlite::ToSql; 2] = [&query_ref, &limit];
            query_rows(sql, &values).ok()?
        }
        Some(agents) => {
            let agents_json = serde_json::to_string(agents).ok()?;
            let agents_ref: &str = agents_json.as_str();
            let sql =
                "SELECT m.agent, m.id, m.role, snippet(messages_fts, 0, '', '', '...', 16) AS snip
                       FROM messages_fts f
                       JOIN messages m ON m.id = f.rowid
                       WHERE messages_fts MATCH ?1 AND m.agent IN (SELECT value FROM json_each(?2))
                       ORDER BY bm25(messages_fts)
                       LIMIT ?3";
            let values: [&dyn rusqlite::ToSql; 3] = [&query_ref, &agents_ref, &limit];
            query_rows(sql, &values).ok()?
        }
    };
    Some(results)
}

/// Searches transcripts; omitted `agents` looks in all but subagent transcripts.
pub fn search_transcript(
    data_dir: &Path,
    keyword: &str,
    limit: usize,
    agents: Option<&[String]>,
) -> Result<Vec<SessionSearchResult>, SessionError> {
    let db = open_db(data_dir)?;
    Ok(search_fts(&db, keyword, limit, agents).unwrap_or_default())
}

impl SessionStore {
    pub fn search_transcript(
        &self,
        keyword: &str,
        limit: usize,
        agents: Option<&[String]>,
    ) -> Result<Vec<SessionSearchResult>, SessionError> {
        self.with(|db| Ok(search_fts(db, keyword, limit, agents).unwrap_or_default()))
    }
}
