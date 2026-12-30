//! The permanent client feed: every event a client can still read, in `push/queue.sqlite`.
//! The file the earlier releases appended to stays as a backup and is read only by the first
//! migration.
mod call_items;
mod import;
mod pending;
mod read;
mod rows;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use kou_protocol::{ApprovalDesignEvent, PushEvent};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, named_params, params};

use crate::storage::StorageError;

pub use call_items::CallLink;
pub use read::{ReadState, pending_keys};
use rows::insert_event;
pub use rows::{event_kind, event_session_id, set_event_id};

fn event_file(legacy: &Path) -> PathBuf {
    match legacy.extension().and_then(|extension| extension.to_str()) {
        Some("json") => legacy.with_extension("sqlite"),
        _ => {
            let mut name = legacy.as_os_str().to_os_string();
            name.push(".sqlite");
            PathBuf::from(name)
        }
    }
}

pub(super) fn scope_other(session: &str, default_session: &str) -> Option<&'static str> {
    (session == default_session).then_some("")
}

const HISTORY_PAGE: &str =
    "SELECT id, body FROM events e INDEXED BY by_session WHERE session = :session AND id < :cursor
    AND kind IN ('user','message','notice','error','progress','call','question','handoff','view')
    AND (kind != 'user' OR json_extract(body, '$.clarificationId') IS NULL)
    AND (kind != 'error' OR NOT EXISTS (SELECT 1 FROM events r WHERE r.kind = 'retry'
      AND r.ref = CAST(e.id AS TEXT) AND r.session IN (:session, :other)))
    UNION ALL
    SELECT id, body FROM events e INDEXED BY by_session WHERE session = :other AND id < :cursor
    AND kind IN ('user','message','notice','error','progress','call','question','handoff','view')
    AND (kind != 'user' OR json_extract(body, '$.clarificationId') IS NULL)
    AND (kind != 'error' OR NOT EXISTS (SELECT 1 FROM events r WHERE r.kind = 'retry'
      AND r.ref = CAST(e.id AS TEXT) AND r.session IN (:session, :other)))
    ORDER BY id DESC LIMIT :limit";

/// The result of storing a message that carries a client delivery id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryAppend {
    Inserted(i64),
    Duplicate,
    Conflict,
}

/// The permanent feed.
pub struct EventStore {
    db: Mutex<Connection>,
    call: OnceLock<CallLink>,
}

impl EventStore {
    /// Opens `push/queue.sqlite`, creating it and importing the legacy log the first time.
    pub fn open(legacy: &Path) -> Result<Self, StorageError> {
        let path = event_file(legacy);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut db = Connection::open(&path)?;
        db.execute_batch("PRAGMA busy_timeout = 5000")?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        match version {
            1 => db.execute_batch(import::ENSURE_DELIVERIES)?,
            0 => {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                tx.execute_batch(import::SCHEMA)?;
                import::import_legacy_log(&tx, legacy)?;
                tx.pragma_update(None, "user_version", 1)?;
                tx.commit()?;
            }
            _ => {
                return Err(StorageError::Schema(
                    "Unsupported event store version".to_owned(),
                ));
            }
        }
        Ok(EventStore {
            db: Mutex::new(db),
            call: OnceLock::new(),
        })
    }

    pub fn in_memory() -> Result<Self, StorageError> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(import::SCHEMA)?;
        db.execute_batch("INSERT INTO metadata VALUES ('test-epoch', 1);")?;
        Ok(EventStore {
            db: Mutex::new(db),
            call: OnceLock::new(),
        })
    }

    pub fn metadata(&self) -> Result<(String, i64), StorageError> {
        let db = self.db.lock().expect("event store");
        let (epoch, next) = db.query_row("SELECT epoch, next FROM metadata", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?;
        Ok((epoch, next))
    }

    pub fn append(&self, event: &PushEvent) -> Result<i64, StorageError> {
        let db = self.db.lock().expect("event store");
        insert_event(&db, event)?;
        db.execute("UPDATE metadata SET next = max(next, ?1)", [event.id() + 1])?;
        Ok(event.id())
    }

    /// Appends a user event carrying a delivery id, deduplicating or refusing a conflicting body.
    pub fn append_user_delivery(
        &self,
        event: PushEvent,
        delivery_id: &str,
        hash: &str,
    ) -> Result<DeliveryAppend, StorageError> {
        let db = self.db.lock().expect("event store");
        let existing: Option<String> = db
            .query_row(
                "SELECT hash FROM deliveries WHERE delivery_id = ?1",
                [delivery_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(prior) = existing {
            return Ok(if prior == hash {
                DeliveryAppend::Duplicate
            } else {
                DeliveryAppend::Conflict
            });
        }
        let tx = db.unchecked_transaction()?;
        let next: i64 = tx.query_row("SELECT next FROM metadata", [], |row| row.get(0))?;
        let id = next.max(1);
        let event = set_event_id(event, id);
        insert_event(&tx, &event)?;
        tx.execute(
            "INSERT OR REPLACE INTO pending(key, id) VALUES (?1, ?2)",
            params![format!("dispatch:{id}"), id],
        )?;
        tx.execute(
            "INSERT INTO deliveries(delivery_id, hash, event_id) VALUES (?1, ?2, ?3)",
            params![delivery_id, hash, id],
        )?;
        tx.execute("UPDATE metadata SET next = ?1", [id + 1])?;
        tx.commit()?;
        Ok(DeliveryAppend::Inserted(id))
    }

    /// The events a client has not seen yet, capped at the page size the feed uses.
    pub fn since(&self, cursor: i64, limit: usize) -> Result<Vec<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let mut statement =
            db.prepare("SELECT body FROM events WHERE id > ?1 ORDER BY id LIMIT ?2")?;
        let rows = statement
            .query_map(params![cursor, limit as i64], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|body| serde_json::from_str::<PushEvent>(&body).ok())
            .collect())
    }

    /// The interactions still open: an unanswered approval, an unfinished turn, a question.
    pub fn pending(&self) -> Result<Vec<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let mut statement =
            db.prepare("SELECT body FROM events WHERE id IN (SELECT id FROM pending) ORDER BY id")?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|body| serde_json::from_str::<PushEvent>(&body).ok())
            .collect())
    }

    /// The next id the feed will hand out and the epoch it belongs to; also used to know how many
    /// events the store holds.
    pub fn cursor(&self) -> Result<i64, StorageError> {
        let db = self.db.lock().expect("event store");
        let max: i64 = db.query_row("SELECT coalesce(max(id), 0) FROM events", [], |row| {
            row.get(0)
        })?;
        Ok(max)
    }

    /// The newest event of a kind pointing at a reference, regardless of session.
    pub fn by_reference(&self, kind: &str, key: &str) -> Result<Option<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let body: Option<String> = db
            .query_row(
                "SELECT body FROM events WHERE kind = ?1 AND ref = ?2 ORDER BY id DESC LIMIT 1",
                params![kind, key],
                |row| row.get(0),
            )
            .optional()?;
        Ok(body.and_then(|body| serde_json::from_str(&body).ok()))
    }

    /// The newest user text in a session, for approval cards that name the request.
    pub fn last_user_text(&self, session: &str) -> Result<Option<String>, StorageError> {
        let db = self.db.lock().expect("event store");
        let body: Option<String> = db
            .query_row(
                "SELECT body FROM events INDEXED BY by_kind WHERE session = ?1 AND kind = 'user' ORDER BY id DESC LIMIT 1",
                [session],
                |row| row.get(0),
            )
            .optional()?;
        Ok(body
            .and_then(|body| serde_json::from_str::<PushEvent>(&body).ok())
            .and_then(|event| match event {
                PushEvent::User(user) => Some(user.text),
                _ => None,
            }))
    }

    /// The user event an upload id already produced, when the client retried the upload.
    pub fn user_upload(&self, upload_id: &str) -> Result<Option<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let body: Option<String> = db
            .query_row(
                "SELECT body FROM events WHERE kind = 'user' AND ref = ?1 ORDER BY id DESC LIMIT 1",
                [upload_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(body.and_then(|body| serde_json::from_str::<PushEvent>(&body).ok()))
    }

    /// One event by id, for retry and reply targets.
    pub fn event(&self, id: i64) -> Result<Option<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let body: Option<String> = db
            .query_row("SELECT body FROM events WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .optional()?;
        Ok(body.and_then(|body| serde_json::from_str(&body).ok()))
    }

    /// The newest event of a kind that points at `key` in a session, used to pair an outcome.
    pub fn related(
        &self,
        kind: &str,
        key: &str,
        session: &str,
    ) -> Result<Option<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let body: Option<String> = db
            .query_row(
                "SELECT body FROM events WHERE kind = ?1 AND ref = ?2 AND session = ?3 ORDER BY id DESC LIMIT 1",
                params![kind, key, session],
                |row| row.get(0),
            )
            .optional()?;
        Ok(body.and_then(|body| serde_json::from_str(&body).ok()))
    }

    /// The newest related event in the session scope (the default session also owns the legacy
    /// rows without a session id).
    pub fn related_in_scope(
        &self,
        kind: &str,
        key: &str,
        session: &str,
        default_session: &str,
    ) -> Result<Option<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let other = scope_other(session, default_session);
        let body: Option<String> = db
            .query_row(
                "SELECT body FROM events WHERE kind = ?1 AND ref = ?2 AND session IN (?3, ?4) ORDER BY id DESC LIMIT 1",
                params![kind, key, session, other],
                |row| row.get(0),
            )
            .optional()?;
        Ok(body.and_then(|body| serde_json::from_str(&body).ok()))
    }

    /// The conversation page in a session, oldest first: spoken events before `before`, capped at
    /// `limit`, with errors already retried left out.
    pub fn history(
        &self,
        session: &str,
        default_session: &str,
        before: Option<f64>,
        limit: i64,
    ) -> Result<Vec<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let other = scope_other(session, default_session);
        let cursor = before.filter(|value| value.is_finite()).unwrap_or(f64::MAX);
        let mut statement = db.prepare(HISTORY_PAGE)?;
        let rows = statement
            .query_map(
                named_params! {
                    ":session": session,
                    ":other": other,
                    ":cursor": cursor,
                    ":limit": limit,
                },
                |row| row.get::<_, String>(1),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let mut events: Vec<PushEvent> = rows
            .into_iter()
            .filter_map(|body| serde_json::from_str(&body).ok())
            .collect();
        events.reverse();
        Ok(events)
    }

    /// User or error events used to pick a retry target and the error it supersedes.
    pub fn retry_events(
        &self,
        session: &str,
        default_session: &str,
        kind: &str,
        range: (i64, i64),
        ascending: bool,
        limit: i64,
    ) -> Result<Vec<PushEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let other = scope_other(session, default_session);
        let (after, before) = range;
        let order = if ascending { "ASC" } else { "DESC" };
        let sql = format!(
            "SELECT body FROM events WHERE session IN (?1, ?2) AND kind = ?3 AND id > ?4 AND id < ?5 ORDER BY id {order} LIMIT ?6"
        );
        let mut statement = db.prepare(&sql)?;
        let rows = statement
            .query_map(params![session, other, kind, after, before, limit], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|body| serde_json::from_str::<PushEvent>(&body).ok())
            .collect())
    }

    /// The newest card drawn for an approval request, if any.
    pub fn approval_design(
        &self,
        request_id: &str,
        session: &str,
        default_session: &str,
    ) -> Result<Option<ApprovalDesignEvent>, StorageError> {
        let db = self.db.lock().expect("event store");
        let other = scope_other(session, default_session);
        let body: Option<String> = db
            .query_row(
                "SELECT body FROM events WHERE kind = 'approval-design' AND json_extract(body, '$.requestId') = ?1 AND session IN (?2, ?3) ORDER BY id DESC LIMIT 1",
                params![request_id, session, other],
                |row| row.get(0),
            )
            .optional()?;
        Ok(body
            .and_then(|body| serde_json::from_str::<PushEvent>(&body).ok())
            .and_then(|event| match event {
                PushEvent::ApprovalDesign(design) => Some(design),
                _ => None,
            }))
    }

    /// Drops whatever the earlier releases logged before the store existed.
    pub fn discard_legacy_file(&self, legacy: &Path) -> std::io::Result<()> {
        if legacy.exists() {
            let backup = legacy.with_extension("json.bak");
            if !backup.exists() {
                fs::copy(legacy, &backup)?;
            }
        }
        Ok(())
    }
}
