//! Transcript rows, summaries, notices and runtime events stored next to the session registry.
use rusqlite::{Connection, OptionalExtension, params};

use super::store::SessionStore;
use super::types::{
    LEGACY_SESSION_ID, SessionError, SessionErrorCode, SessionMeta, TranscriptMessage,
    TranscriptRole, is_valid_segment, now_iso,
};

/// Work that outlives its chat must not bring deleted content back. Subagent and routine
/// transcripts use other ids and are kept.
pub(super) fn is_deleted_chat(db: &Connection, id: &str) -> Result<bool, SessionError> {
    let looks_like_chat = id == LEGACY_SESSION_ID
        || (id.len() == 25
            && id.starts_with('s')
            && id[1..].bytes().all(|b| b.is_ascii_hexdigit()));
    if !looks_like_chat {
        return Ok(false);
    }
    let any: Option<i64> = db
        .query_row("SELECT 1 FROM sessions LIMIT 1", [], |row| row.get(0))
        .optional()?;
    if any.is_none() {
        return Ok(false);
    }
    let known: Option<i64> = db
        .query_row("SELECT 1 FROM sessions WHERE id = ?1", [id], |row| {
            row.get(0)
        })
        .optional()?;
    Ok(known.is_none())
}

impl SessionStore {
    pub fn append_messages(
        &self,
        agent: &str,
        messages: &[TranscriptMessage],
    ) -> Result<usize, SessionError> {
        if messages.is_empty() {
            return Ok(0);
        }
        if !is_valid_segment(agent) {
            return Err(SessionError::refused(
                SessionErrorCode::InvalidName,
                "invalid agent id",
            ));
        }
        self.with(|db| {
            if is_deleted_chat(db, agent)? {
                return Ok(0);
            }
            let tx = db.unchecked_transaction()?;
            let at = now_iso();
            for message in messages {
                tx.execute(
                    "INSERT INTO messages(agent, role, content, name, at, raw) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        agent,
                        message.role.as_str(),
                        message.content,
                        message.name,
                        message.at.clone().unwrap_or_else(|| at.clone()),
                        message.raw
                    ],
                )?;
            }
            tx.execute("INSERT INTO meta(agent) VALUES (?1) ON CONFLICT(agent) DO NOTHING", [agent])?;
            tx.commit()?;
            Ok(messages.len())
        })
    }

    pub fn load_transcript(&self, agent: &str) -> Result<Vec<TranscriptMessage>, SessionError> {
        self.with(|db| {
            let mut statement = db.prepare(
                "SELECT role, content, name, at, raw FROM messages WHERE agent = ?1 ORDER BY id",
            )?;
            let rows = statement
                .query_map([agent], row_to_message)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Messages after `from`, the pending window a turn needs.
    pub fn load_transcript_from(
        &self,
        agent: &str,
        from: i64,
    ) -> Result<Vec<TranscriptMessage>, SessionError> {
        self.with(|db| {
            let mut statement = db.prepare(
                "SELECT role, content, name, at, raw FROM messages WHERE agent = ?1 ORDER BY id LIMIT -1 OFFSET ?2",
            )?;
            let rows = statement
                .query_map(params![agent, from.max(0)], row_to_message)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn meta(&self, agent: &str) -> Result<SessionMeta, SessionError> {
        self.with(|db| {
            db.execute(
                "INSERT INTO meta(agent) VALUES (?1) ON CONFLICT(agent) DO NOTHING",
                [agent],
            )?;
            let cursor: i64 =
                db.query_row("SELECT cursor FROM meta WHERE agent = ?1", [agent], |row| {
                    row.get(0)
                })?;
            Ok(SessionMeta { cursor })
        })
    }

    /// Keeps the exact message the model received for a stored user row, so later turns replay it.
    pub fn save_sent_user_message(
        &self,
        agent: &str,
        content: &str,
        raw: &str,
    ) -> Result<(), SessionError> {
        self.with(|db| {
            db.execute(
                "UPDATE messages SET raw = ?1 WHERE id =
                   (SELECT MAX(id) FROM messages WHERE agent = ?2 AND role = 'user' AND content = ?3)",
                params![raw, agent, content],
            )?;
            Ok(())
        })
    }

    /// One transaction: a crash between the writes would leave the new body with the old cursor.
    pub fn save_summary(
        &self,
        agent: &str,
        body: &str,
        cursor_to: i64,
    ) -> Result<(), SessionError> {
        self.with(|db| {
            if is_deleted_chat(db, agent)? {
                return Ok(());
            }
            let tx = db.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO summaries(agent, body) VALUES (?1, ?2)
                 ON CONFLICT(agent) DO UPDATE SET body = excluded.body",
                params![agent, body],
            )?;
            tx.execute(
                "INSERT INTO meta(agent, cursor) VALUES (?1, ?2)
                 ON CONFLICT(agent) DO UPDATE SET cursor = MAX(meta.cursor, excluded.cursor)",
                params![agent, cursor_to],
            )?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn summary_body(&self, agent: &str) -> Result<String, SessionError> {
        self.with(|db| {
            let body: Option<String> = db
                .query_row(
                    "SELECT body FROM summaries WHERE agent = ?1",
                    [agent],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(body.unwrap_or_default())
        })
    }

    pub fn append_event(&self, kind: &str, detail: &str) -> Result<(), SessionError> {
        self.with(|db| {
            db.execute(
                "INSERT INTO events(ts, kind, detail) VALUES (?1, ?2, ?3)",
                params![now_iso(), kind, detail],
            )?;
            Ok(())
        })
    }

    /// A product notice sent outside a turn: the next gap is measured from the last contact.
    pub fn record_notice(&self, agent: &str, text: &str) -> Result<(), SessionError> {
        self.with(|db| {
            if is_deleted_chat(db, agent)? {
                return Ok(());
            }
            let clipped: String = text.chars().take(2000).collect();
            db.execute(
                "INSERT INTO notices(agent, at, text) VALUES (?1, ?2, ?3)",
                params![agent, now_iso(), clipped],
            )?;
            Ok(())
        })
    }

    pub fn last_notice_at(&self, agent: &str) -> Result<Option<String>, SessionError> {
        self.with(|db| {
            let at: Option<String> = db
                .query_row(
                    "SELECT at FROM notices WHERE agent = ?1 ORDER BY id DESC LIMIT 1",
                    [agent],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(at)
        })
    }
}

fn row_to_message(row: &rusqlite::Row<'_>) -> rusqlite::Result<TranscriptMessage> {
    let role: String = row.get(0)?;
    Ok(TranscriptMessage {
        role: TranscriptRole::parse(&role).unwrap_or(TranscriptRole::User),
        content: row.get(1)?,
        name: row.get(2)?,
        at: row.get(3)?,
        raw: row.get(4)?,
    })
}
