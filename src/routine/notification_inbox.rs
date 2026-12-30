//! Persistent notification inbox tables and dispatch claiming.
use crate::util::uuid::random_uuid;
use std::path::{Component, Path, PathBuf};

use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use super::RoutineError;
use super::model::{RoutineJob, RoutineNotifications};
use super::notification_batch::{NotificationBatch, NotificationCase};

pub use super::notification_batch::{
    NotificationBatchEvent, NotificationEvent, notification_case_text, notification_event_payload,
    parse_notification_batch, parse_notification_value,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationInboxJob {
    pub name: String,
    pub created_at: String,
    pub notifications: Option<RoutineNotifications>,
}

impl NotificationInboxJob {
    pub fn from_job(job: &RoutineJob) -> Self {
        NotificationInboxJob {
            name: job.name.clone(),
            created_at: job.created_at.clone(),
            notifications: job.notifications.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationCaseRef {
    pub id: String,
    pub revision: i64,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(Component::RootDir.as_os_str()),
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

fn absolute_from(base: &Path, path: &Path) -> PathBuf {
    if path.is_absolute() {
        return normalize_path(path);
    }
    let base = if base.is_absolute() {
        normalize_path(base)
    } else {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        normalize_path(&cwd.join(base))
    };
    normalize_path(&base.join(path))
}

fn inbox_key(data_dir: &Path, job: &NotificationInboxJob) -> Result<String, RoutineError> {
    let script = job
        .notifications
        .as_ref()
        .map(|value| value.script_path.as_str())
        .ok_or_else(|| RoutineError::Invalid("This routine has no notification source".into()))?;
    let resolved = absolute_from(data_dir, Path::new(script));
    let key = serde_json::to_string(&[
        serde_json::Value::String(job.name.clone()),
        serde_json::Value::String(job.created_at.clone()),
        serde_json::Value::String(resolved.to_string_lossy().into_owned()),
    ])?;
    Ok(sha256_hex(&key))
}

pub fn delete_notification_inbox(
    data_dir: &Path,
    job: &NotificationInboxJob,
) -> Result<(), RoutineError> {
    let inbox = inbox_key(data_dir, job)?;
    super::executions::run_db(data_dir, |db| {
        for table in ["notification_events", "notification_cases"] {
            db.execute(&format!("DELETE FROM {table} WHERE inbox = ?1"), [&inbox])?;
        }
        db.execute("DELETE FROM notification_inboxes WHERE id = ?1", [&inbox])?;
        Ok(())
    })
}

pub fn get_notification_cursor(
    data_dir: &Path,
    job: &NotificationInboxJob,
) -> Result<Option<String>, RoutineError> {
    let inbox = inbox_key(data_dir, job)?;
    super::executions::run_db(data_dir, |db| {
        let cursor = db
            .query_row(
                "SELECT cursor FROM notification_inboxes WHERE id = ?1",
                [&inbox],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?;
        Ok(cursor.flatten())
    })
}

struct OpenCase {
    id: String,
    opened_at: i64,
    dispatched: i64,
}

pub fn ingest_notification_batch(
    data_dir: &Path,
    job: &NotificationInboxJob,
    batch: &NotificationBatch,
) -> Result<(), RoutineError> {
    if batch.cursor.is_none() && batch.events.is_empty() {
        return Ok(());
    }
    let inbox = inbox_key(data_dir, job)?;
    let cooldown_ms = job
        .notifications
        .as_ref()
        .and_then(|value| value.cooldown_ms);
    let max_wait_ms = job
        .notifications
        .as_ref()
        .and_then(|value| value.max_wait_ms);
    let mut db = crate::storage::open_db(data_dir)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = now_ms();
    for event in &batch.events {
        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM notification_events WHERE inbox = ?1 AND id = ?2",
                params![inbox, event.id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_some() {
            continue;
        }
        let group = event.group.as_deref().unwrap_or(&event.id);
        let current: Option<OpenCase> = tx
            .query_row(
                "SELECT id, opened_at, dispatched FROM notification_cases
                 WHERE inbox = ?1 AND thread_id = ?2 AND resolution IS NULL",
                params![inbox, group],
                |row| {
                    Ok(OpenCase {
                        id: row.get(0)?,
                        opened_at: row.get(1)?,
                        dispatched: row.get(2)?,
                    })
                },
            )
            .optional()?;
        let case_id = current
            .as_ref()
            .map(|case| case.id.clone())
            .unwrap_or_else(random_uuid);
        let fresh = current.is_none() || current.as_ref().is_some_and(|case| case.dispatched == 1);
        let opened_at = if fresh {
            now
        } else {
            current.as_ref().map_or(now, |case| case.opened_at)
        };
        let due_at = match cooldown_ms {
            None => now,
            Some(cooldown) => {
                let wait_until = max_wait_ms
                    .map(|max| opened_at.saturating_add(max))
                    .unwrap_or(i64::MAX);
                now.saturating_add(cooldown).min(wait_until)
            }
        };
        if current.is_none() {
            tx.execute(
                "INSERT INTO notification_cases(id, inbox, thread_id, changed_at, opened_at, due_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![case_id, inbox, group, now, opened_at, due_at],
            )?;
        }
        tx.execute(
            "INSERT INTO notification_events(inbox, id, case_id, at, snapshot)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![inbox, event.id, case_id, event.at, event.snapshot],
        )?;
        tx.execute(
            "UPDATE notification_cases
             SET revision = revision + 1, changed_at = ?1, due_at = ?2, dispatched = 0
             WHERE id = ?3",
            params![now, due_at, case_id],
        )?;
        if current.as_ref().is_some_and(|case| case.dispatched == 1) {
            tx.execute(
                "UPDATE notification_cases SET opened_at = ?1 WHERE id = ?2",
                params![opened_at, case_id],
            )?;
        }
    }
    if let Some(cursor) = &batch.cursor {
        tx.execute(
            "INSERT INTO notification_inboxes(id, cursor) VALUES (?1, ?2)
             ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor",
            params![inbox, cursor],
        )?;
    }
    tx.commit()?;
    Ok(())
}

const SELECT_CASE: &str = "
  SELECT id, revision, thread_id, opened_at, due_at,
    (SELECT json_group_array(json_object('id', e.id, 'at', e.at, 'snapshot', e.snapshot)
       ORDER BY julianday(e.at), e.rowid)
     FROM notification_events e WHERE e.case_id = c.id) AS events
  FROM notification_cases c
";

struct CaseRow {
    id: String,
    revision: i64,
    thread_id: String,
    opened_at: i64,
    due_at: i64,
    events: String,
}

fn case_from_row(row: CaseRow) -> Result<NotificationCase, RoutineError> {
    let events: Vec<NotificationEvent> = serde_json::from_str(&row.events)?;
    Ok(NotificationCase {
        id: row.id,
        revision: row.revision,
        group: row.thread_id,
        opened_at: row.opened_at,
        due_at: row.due_at,
        events,
    })
}

fn map_case_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CaseRow> {
    Ok(CaseRow {
        id: row.get(0)?,
        revision: row.get(1)?,
        thread_id: row.get(2)?,
        opened_at: row.get(3)?,
        due_at: row.get(4)?,
        events: row.get(5)?,
    })
}

pub fn get_notification_case(
    data_dir: &Path,
    job: &NotificationInboxJob,
    id: &str,
) -> Result<Option<NotificationCase>, RoutineError> {
    let inbox = inbox_key(data_dir, job)?;
    let row = super::executions::run_db(data_dir, |db| {
        let row = db
            .query_row(
                &format!("{SELECT_CASE} WHERE inbox = ?1 AND id = ?2 AND resolution IS NULL"),
                params![inbox, id],
                map_case_row,
            )
            .optional()?;
        Ok(row)
    })?;
    row.map(case_from_row).transpose()
}

pub fn list_notification_cases(
    data_dir: &Path,
    job: &NotificationInboxJob,
    limit: usize,
    offset: usize,
) -> Result<Vec<NotificationCase>, RoutineError> {
    list_notification_cases_at(data_dir, job, limit, offset, now_ms())
}

pub fn list_notification_cases_at(
    data_dir: &Path,
    job: &NotificationInboxJob,
    limit: usize,
    offset: usize,
    now: i64,
) -> Result<Vec<NotificationCase>, RoutineError> {
    let inbox = inbox_key(data_dir, job)?;
    let rows = super::executions::run_db(data_dir, |db| {
        let mut statement = db.prepare(&format!(
            "{SELECT_CASE}
             WHERE inbox = ?1 AND resolution IS NULL AND dispatched = 0
               AND due_at <= ?2 AND next_attempt_at <= ?2
             ORDER BY due_at, rowid LIMIT ?3 OFFSET ?4"
        ))?;
        let rows = statement
            .query_map(
                params![inbox, now, limit as i64, offset as i64],
                map_case_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })?;
    rows.into_iter().map(case_from_row).collect()
}

pub fn mark_notification_dispatched(
    data_dir: &Path,
    job: &NotificationInboxJob,
    id: &str,
    revision: i64,
) -> Result<bool, RoutineError> {
    let inbox = inbox_key(data_dir, job)?;
    let changed = super::executions::run_db(data_dir, |db| {
        let changed = db.execute(
            "UPDATE notification_cases SET dispatched = 1
             WHERE inbox = ?1 AND id = ?2 AND revision = ?3 AND resolution IS NULL AND dispatched = 0",
            params![inbox, id, revision],
        )?;
        Ok(changed as u64)
    })?;
    Ok(changed != 0)
}

pub fn list_dispatched_notification_cases(
    data_dir: &Path,
    job: &NotificationInboxJob,
) -> Result<Vec<NotificationCaseRef>, RoutineError> {
    let inbox = inbox_key(data_dir, job)?;
    super::executions::run_db(data_dir, |db| {
        let mut statement = db.prepare(
            "SELECT id, revision FROM notification_cases
             WHERE inbox = ?1 AND resolution IS NULL AND dispatched = 1",
        )?;
        let rows = statement
            .query_map([inbox], |row| {
                Ok(NotificationCaseRef {
                    id: row.get(0)?,
                    revision: row.get(1)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

pub fn release_notification_dispatch(
    data_dir: &Path,
    job: &NotificationInboxJob,
    id: &str,
    revision: i64,
    error: Option<&str>,
) -> Result<(), RoutineError> {
    let inbox = inbox_key(data_dir, job)?;
    let now = now_ms();
    super::executions::run_db(data_dir, |db| {
        let attempts: Option<i64> = db
            .query_row(
                "SELECT attempts FROM notification_cases
                 WHERE inbox = ?1 AND id = ?2 AND revision = ?3 AND resolution IS NULL",
                params![inbox, id, revision],
                |row| row.get(0),
            )
            .optional()?;
        let Some(attempts) = attempts else {
            return Ok(());
        };
        let exponent = attempts.clamp(0, 6) as u32;
        let delay = 30_000i64
            .saturating_mul(2i64.pow(exponent))
            .min(30 * 60_000);
        let clipped = error.map(|text| text.chars().take(1000).collect::<String>());
        db.execute(
            "UPDATE notification_cases SET dispatched = 0, attempts = attempts + 1,
               next_attempt_at = ?1, last_error = ?2
             WHERE inbox = ?3 AND id = ?4 AND revision = ?5 AND resolution IS NULL",
            params![now.saturating_add(delay), clipped, inbox, id, revision],
        )?;
        Ok(())
    })
}
