//! Shared read marks and diagnostics over the event feed.
use kou_protocol::{PushEvent, ReadEvent};
use rusqlite::{OptionalExtension, params};

use super::{EventStore, scope_other};
use crate::storage::StorageError;

/// The shared read mark of a session and how much arrived after it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadState {
    pub through: Option<i64>,
    pub unread: i64,
    pub oldest_id: Option<i64>,
    pub oldest_at: Option<i64>,
}

impl EventStore {
    /// The shared read mark of a session and what arrived after it; no mark until a client sets one.
    pub fn read_state(
        &self,
        session: &str,
        default_session: &str,
    ) -> Result<ReadState, StorageError> {
        let db = self.db.lock().expect("event store");
        let through: Option<i64> = db
            .query_row(
                "SELECT json_extract(body, '$.through') FROM events WHERE session = ?1 AND kind = 'read' ORDER BY id DESC LIMIT 1",
                [session],
                |row| row.get(0),
            )
            .optional()?;
        let other = scope_other(session, default_session);
        let (unread, oldest_id): (i64, Option<i64>) = db.query_row(
            "SELECT count(CASE WHEN kind != 'question' AND kind != 'notice' THEN 1 END), min(id)
             FROM events WHERE session IN (?1, ?2) AND kind IN ('message','view','notice','question') AND id > ?3",
            params![session, other, through.unwrap_or(0)],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let oldest_at = match oldest_id {
            Some(id) => db
                .query_row(
                    "SELECT CAST(json_extract(body, '$.at') AS INTEGER) FROM events WHERE id = ?1",
                    [id],
                    |row| row.get(0),
                )
                .optional()?
                .flatten(),
            None => None,
        };
        Ok(ReadState {
            through,
            unread,
            oldest_id,
            oldest_at,
        })
    }

    /// The newest spoken event of a session: the message or user row shown in the list.
    pub fn last_message(
        &self,
        session: &str,
        default_session: &str,
    ) -> Result<Option<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let other = scope_other(session, default_session);
        let body: Option<String> = db
            .query_row(
                "SELECT body FROM events WHERE session IN (?1, ?2)
                 AND kind IN ('user','message')
                 AND (kind != 'user' OR json_extract(body, '$.clarificationId') IS NULL)
                 ORDER BY id DESC LIMIT 1",
                params![session, other],
                |row| row.get(0),
            )
            .optional()?;
        Ok(body.and_then(|body| serde_json::from_str::<PushEvent>(&body).ok()))
    }

    /// The stored delivery hash of a client delivery id, when the store already saw it.
    pub fn delivery_hash(&self, delivery_id: &str) -> Result<Option<String>, StorageError> {
        let db = self.db.lock().expect("event store");
        Ok(db
            .query_row(
                "SELECT hash FROM deliveries WHERE delivery_id = ?1",
                [delivery_id],
                |row| row.get(0),
            )
            .optional()?)
    }

    /// Whether a stored user event is the synthesized clarification answer hidden from clients.
    pub fn has_clarification(&self, id: i64) -> Result<bool, StorageError> {
        let db = self.db.lock().expect("event store");
        let value: Option<Option<rusqlite::types::Value>> = db
            .query_row(
                "SELECT json_extract(body, '$.clarificationId') FROM events WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(value.flatten().is_some())
    }

    /// Moves a session's shared read mark forward and returns the unread count afterwards.
    pub fn mark_read(
        &self,
        session: &str,
        default_session: &str,
        through: i64,
    ) -> Result<i64, StorageError> {
        let target = through.min(self.cursor()?);
        let before = self.read_state(session, default_session)?;
        let seen = before.through.is_some()
            && match before.oldest_id {
                None => true,
                Some(oldest) => oldest > target,
            };
        if seen {
            return Ok(before.unread);
        }
        self.append_new(PushEvent::Read(ReadEvent {
            id: 0,
            at: chrono::Utc::now().timestamp_millis(),
            session_id: Some(session.to_owned()),
            through: target,
        }))?;
        Ok(self.read_state(session, default_session)?.unread)
    }
}

/// Reads the pending interaction keys, for tests and diagnostics.
pub fn pending_keys(store: &EventStore) -> Result<Vec<String>, StorageError> {
    let db = store.db.lock().expect("event store");
    let mut statement = db.prepare("SELECT key FROM pending ORDER BY key")?;
    let keys = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(keys)
}
