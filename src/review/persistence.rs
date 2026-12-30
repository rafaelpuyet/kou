// SQLite state of the review cadence, pending work, replay receipts and transcript windows.
use std::path::Path;

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

use crate::session::{LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole};

use super::self_review::{REVIEW_THRESHOLD_USER_MESSAGES, ReceiptMap, ReviewCadence};

pub(super) fn default_session_id(data_dir: &Path) -> String {
    session_store(data_dir)
        .and_then(|store| store.default_session_id().ok())
        .unwrap_or_else(|| LEGACY_SESSION_ID.to_owned())
}

pub(super) fn live_session(data_dir: &Path, session_id: &str) -> bool {
    session_store(data_dir)
        .and_then(|store| store.session(session_id).ok().flatten())
        .is_some()
}

fn session_store(data_dir: &Path) -> Option<SessionStore> {
    crate::storage::open_db(data_dir)
        .ok()
        .map(SessionStore::open)
}

fn read_progress(db: &Connection, session: &str) -> (i64, i64, i64, i64) {
    let row = db
        .query_row(
            "SELECT users, tools, tokens, completed FROM review_progress WHERE session=?1",
            [session],
            |row| {
                Ok((
                    row.get::<_, Option<i64>>(0)?.unwrap_or(0),
                    row.get::<_, Option<i64>>(1)?.unwrap_or(0),
                    row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                    row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                ))
            },
        )
        .optional();
    match row {
        Ok(Some(row)) => row,
        Ok(None) | Err(_) => (0, 0, 0, 0),
    }
}

/// Applies one turn to the cadence and, when a threshold or force fires, queues a review.
pub(super) fn record_turn(
    data_dir: &Path,
    session: &str,
    turn: &[TranscriptMessage],
    force: bool,
    has_loader: bool,
) -> Option<(i64, String)> {
    crate::storage::with_db(data_dir, |db| {
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO review_progress(session) VALUES (?1)",
            [session],
        )?;
        let (users, tools, tokens, completed) = read_progress(&tx, session);
        let mut cadence = ReviewCadence::default();
        cadence.user_messages = users.max(0) as u64;
        cadence.tool_calls = tools.max(0) as u64;
        cadence.output_tokens = tokens.max(0) as u64;
        if !cadence.ingest(turn) && !force {
            tx.execute(
                "UPDATE review_progress SET users=?1, tools=?2 WHERE session=?3",
                params![
                    cadence.user_messages as i64,
                    cadence.tool_calls as i64,
                    session
                ],
            )?;
            tx.commit()?;
            return Ok(None);
        }
        let reason = if force {
            "compaction".to_owned()
        } else {
            cadence.fired_by()
        };
        let last_id: i64 = if has_loader {
            0
        } else {
            db.query_row(
                "SELECT max(id) AS id FROM messages WHERE agent=?1",
                [session],
                |row| row.get::<_, Option<i64>>(0),
            )
            .optional()?
            .flatten()
            .unwrap_or(0)
        };
        if last_id > completed {
            tx.execute(
                "INSERT OR IGNORE INTO review_pending(session, last_id, reason) VALUES (?1, ?2, ?3)",
                params![session, last_id, reason],
            )?;
        }
        if !force {
            tx.execute(
                "UPDATE review_progress SET users=0, tools=0, tokens=0 WHERE session=?1",
                [session],
            )?;
        }
        tx.commit()?;
        if last_id != 0 && last_id <= completed {
            return Ok(None);
        }
        Ok(Some((last_id, reason)))
    })
    .ok()
    .flatten()
}

pub(super) fn add_output_tokens(data_dir: &Path, session: &str, n: i64) {
    let _ = crate::storage::with_db(data_dir, |db| {
        db.execute(
            "INSERT INTO review_progress(session, tokens) VALUES (?1, ?2)
             ON CONFLICT(session) DO UPDATE SET tokens = tokens + excluded.tokens",
            params![session, n],
        )?;
        Ok(())
    });
}

pub(super) fn mark_completed(data_dir: &Path, session_id: &str, last_id: i64) {
    let _ = crate::storage::with_db(data_dir, |db| {
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "UPDATE review_progress SET completed=max(completed, ?1) WHERE session=?2",
            params![last_id, session_id],
        )?;
        tx.execute(
            "DELETE FROM review_pending WHERE session=?1 AND last_id=?2",
            params![session_id, last_id],
        )?;
        tx.commit()?;
        Ok(())
    });
}

pub(super) fn pending_rows(data_dir: &Path) -> Vec<(String, i64, String)> {
    crate::storage::with_db(data_dir, |db| {
        let mut statement =
            db.prepare("SELECT session, last_id, reason FROM review_pending ORDER BY last_id")?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
    .unwrap_or_default()
}

pub(super) fn read_receipts(data_dir: &Path, session: &str, last_id: i64) -> ReceiptMap {
    let raw = crate::storage::with_db(data_dir, |db| {
        let value = db
            .query_row(
                "SELECT writes FROM review_pending WHERE session=?1 AND last_id=?2",
                params![session, last_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?;
        Ok(value.flatten())
    })
    .ok()
    .flatten();
    raw.and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| {
            value.as_object().map(|map| {
                map.iter()
                    .filter_map(|(key, item)| {
                        item.as_str().map(|text| (key.clone(), text.to_owned()))
                    })
                    .collect()
            })
        })
        .unwrap_or_default()
}

pub(super) fn review_window(
    data_dir: &Path,
    session_id: &str,
    last_id: i64,
) -> Vec<TranscriptMessage> {
    let offset = REVIEW_THRESHOLD_USER_MESSAGES as i64 - 1;
    let result = crate::storage::with_db(data_dir, |db| {
        let mut statement = db.prepare(
            "SELECT role, content, name, at, raw FROM messages
             WHERE agent=?1 AND id<=?2
               AND id>=coalesce((SELECT id FROM messages
                 WHERE agent=?3 AND id<=?4 AND role='user' AND coalesce(name,'')=''
                 ORDER BY id DESC LIMIT 1 OFFSET ?5), 0)
               AND EXISTS(SELECT 1 FROM review_pending WHERE session=?6 AND last_id=?7)
             ORDER BY id",
        )?;
        let rows = statement
            .query_map(
                params![
                    session_id, last_id, session_id, last_id, offset, session_id, last_id
                ],
                |row| {
                    let role: String = row.get(0)?;
                    Ok(TranscriptMessage {
                        role: TranscriptRole::parse(&role).unwrap_or(TranscriptRole::User),
                        content: row.get(1)?,
                        name: row.get(2)?,
                        at: row.get(3)?,
                        raw: row.get(4)?,
                    })
                },
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    });
    result.unwrap_or_default()
}
