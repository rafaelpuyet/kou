//! Result delivery: formats the notice the parent reads, keeps the pending wake-up in
//! SQLite together with the message, and schedules it until the transport accepts it.
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use rusqlite::{Connection, OptionalExtension, params};

use super::pool::{SubagentOutcome, format_subagent_result};
use super::sessions::now_iso;
use crate::session::{TranscriptMessage, TranscriptRole};
use crate::storage::{StorageError, with_db};

pub const SUBAGENT_MESSAGE_NAME: &str = "delegate_task";

pub fn subagent_result_tag(id: &str, at: &str) -> String {
    format!("{id}@{at}")
}

pub fn subagent_result_message(outcome: &SubagentOutcome, at: &str) -> TranscriptMessage {
    TranscriptMessage {
        role: TranscriptRole::Assistant,
        name: Some(SUBAGENT_MESSAGE_NAME.to_owned()),
        content: format_subagent_result(outcome, Some(&subagent_result_tag(&outcome.id, at))),
        at: Some(at.to_owned()),
        raw: None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingSubagentResult {
    pub id: String,
    pub at: String,
    pub ok: bool,
}

pub fn subagent_result_trigger(notice: &PendingSubagentResult) -> String {
    let marker = format!(
        "[subagent-result:{}]",
        subagent_result_tag(&notice.id, &notice.at)
    );
    if !notice.ok {
        return format!(
            "[subagent notice] A background subagent did not produce a result; the message tagged {marker} says why."
        );
    }
    format!(
        "[subagent notice] A background subagent finished. Its result is the message tagged {marker}, which is not \
         necessarily the previous message; read it and decide whether there is anything worth telling the user."
    )
}

fn is_valid_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'-'))
}

fn is_deleted_chat(db: &Connection, id: &str) -> Result<bool, StorageError> {
    let looks_like_chat = id == crate::session::LEGACY_SESSION_ID
        || (id.len() == 25
            && id.starts_with('s')
            && id[1..].bytes().all(|byte| byte.is_ascii_hexdigit()));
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

/// The result and its pending wake-up survive a restart together.
pub fn record_pending_subagent_result(
    data_dir: &std::path::Path,
    agent_id: &str,
    result: &PendingSubagentResult,
    message: &TranscriptMessage,
) -> Result<(), StorageError> {
    if !is_valid_segment(agent_id) {
        return Err(StorageError::Schema("invalid agent id".to_owned()));
    }
    with_db(data_dir, |db| {
        let tx = db.unchecked_transaction()?;
        let changed = tx.execute(
            "INSERT INTO pending_subagent_results(agent, id, at, ok) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(agent, id, at) DO NOTHING",
            params![agent_id, result.id, result.at, i64::from(result.ok)],
        )?;
        if changed != 0 && !is_deleted_chat(&tx, agent_id)? {
            tx.execute(
                "INSERT INTO messages(agent, role, content, name, at, raw) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    agent_id,
                    message.role.as_str(),
                    message.content,
                    message.name,
                    message.at.clone().unwrap_or_else(now_iso),
                    message.raw,
                ],
            )?;
            tx.execute(
                "INSERT INTO meta(agent) VALUES (?1) ON CONFLICT(agent) DO NOTHING",
                [agent_id],
            )?;
        }
        tx.commit()?;
        Ok(())
    })
}

pub fn remove_pending_subagent_result(
    data_dir: &std::path::Path,
    agent_id: &str,
    result: &PendingSubagentResult,
) -> Result<(), StorageError> {
    if !is_valid_segment(agent_id) {
        return Err(StorageError::Schema("invalid agent id".to_owned()));
    }
    with_db(data_dir, |db| {
        db.execute(
            "DELETE FROM pending_subagent_results WHERE agent = ?1 AND id = ?2 AND at = ?3",
            params![agent_id, result.id, result.at],
        )?;
        Ok(())
    })
}

pub fn list_pending_subagent_results(
    data_dir: &std::path::Path,
    agent_id: &str,
) -> Result<Vec<PendingSubagentResult>, StorageError> {
    if !is_valid_segment(agent_id) {
        return Err(StorageError::Schema("invalid agent id".to_owned()));
    }
    with_db(data_dir, |db| {
        let mut statement = db.prepare(
            "SELECT id, at, ok FROM pending_subagent_results WHERE agent = ?1 ORDER BY at, id",
        )?;
        let rows = statement
            .query_map([agent_id], |row| {
                Ok(PendingSubagentResult {
                    id: row.get(0)?,
                    at: row.get(1)?,
                    ok: row.get::<_, i64>(2)? == 1,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

/// Runs when a worker outcome is ready to reach the parent. `Ok(())` releases the run record;
/// `Err` keeps it in `delivering` so a restart retries without rerunning the worker.
pub type ResultHandler = Arc<
    dyn Fn(SubagentOutcome, String, String) -> BoxFuture<'static, Result<(), String>> + Send + Sync,
>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoticeMessage {
    pub session_id: String,
    pub id: String,
    pub text: String,
    pub name: String,
}

/// The wake-up event a pending subagent notice sends to its parent chat.
pub fn subagent_notice_message(session_id: &str, notice: &PendingSubagentResult) -> NoticeMessage {
    NoticeMessage {
        session_id: session_id.to_owned(),
        id: notice.id.clone(),
        text: subagent_result_trigger(notice),
        name: SUBAGENT_MESSAGE_NAME.to_owned(),
    }
}

pub type NoticeScheduler =
    Arc<dyn Fn(NoticeMessage) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;

pub struct SubagentDelivery {
    data_dir: PathBuf,
    schedule: NoticeScheduler,
}

impl SubagentDelivery {
    pub fn new(data_dir: impl Into<PathBuf>, schedule: NoticeScheduler) -> Self {
        SubagentDelivery {
            data_dir: data_dir.into(),
            schedule,
        }
    }

    pub fn handler(self: Arc<Self>) -> ResultHandler {
        Arc::new(move |outcome, at, session_id| {
            let delivery = self.clone();
            Box::pin(async move { delivery.deliver(outcome, Some(&at), &session_id).await })
        })
    }

    pub async fn deliver(
        &self,
        outcome: SubagentOutcome,
        at: Option<&str>,
        session_id: &str,
    ) -> Result<(), String> {
        let stamp = at.map(str::to_owned).unwrap_or_else(now_iso);
        let notice = PendingSubagentResult {
            id: outcome.id.clone(),
            at: stamp.clone(),
            ok: outcome.ok,
        };
        let message = subagent_result_message(&outcome, &stamp);
        record_pending_subagent_result(&self.data_dir, session_id, &notice, &message)
            .map_err(|error| error.to_string())?;
        let _ = self.deliver_notice(&notice, session_id).await;
        Ok(())
    }

    async fn deliver_notice(
        &self,
        notice: &PendingSubagentResult,
        session_id: &str,
    ) -> Result<(), String> {
        (self.schedule)(subagent_notice_message(session_id, notice)).await?;
        remove_pending_subagent_result(&self.data_dir, session_id, notice)
            .map_err(|error| error.to_string())
    }

    /// Retries every pending notice for the given chat sessions; failed ones stay queued.
    pub async fn resume_notices(&self, sessions: &[String]) -> usize {
        let mut delivered = 0;
        for session_id in sessions {
            let Ok(notices) = list_pending_subagent_results(&self.data_dir, session_id) else {
                continue;
            };
            for notice in notices {
                if self.deliver_notice(&notice, session_id).await.is_ok() {
                    delivered += 1;
                }
            }
        }
        delivered
    }
}
