//! Persisted routine runs in `routine_sessions`, plus the in-memory manual-run guard.
use crate::util::uuid::random_uuid;
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::RoutineError;
use super::model::RoutineJob;

static MANUAL_RUNS: Mutex<Option<HashSet<String>>> = Mutex::new(None);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RoutinePhase {
    #[default]
    New,
    ScriptRunning,
    ScriptDone,
    Model,
    Output,
    Delivering,
    Complete,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct RoutineReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SavedCall {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub input: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationMarker {
    pub id: String,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineSession {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scheduled_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_failures: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_failures: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<RoutineReport>,
    pub id: String,
    pub job: String,
    pub phase: RoutinePhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script_output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script_failed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub messages: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calls: Option<Vec<SavedCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub definition: Option<RoutineJob>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notification: Option<NotificationMarker>,
}

impl RoutineSession {
    pub fn new(
        id: impl Into<String>,
        job: impl Into<String>,
        definition: Option<RoutineJob>,
        origin: &str,
        notification: Option<NotificationMarker>,
    ) -> Self {
        RoutineSession {
            scheduled_at: None,
            model_failures: None,
            delivery_failures: None,
            retry_at: None,
            report: None,
            id: id.into(),
            job: job.into(),
            phase: RoutinePhase::New,
            script_output: None,
            script_failed: None,
            user_message: None,
            messages: None,
            calls: None,
            output: None,
            definition,
            origin: Some(origin.to_owned()),
            notification,
        }
    }
}

fn parse_state(state: &str) -> Result<RoutineSession, RoutineError> {
    serde_json::from_str(state).map_err(RoutineError::Json)
}

pub fn latest_routine_session(
    data_dir: &Path,
    job: &str,
    active_only: bool,
) -> Result<Option<RoutineSession>, RoutineError> {
    let query = if active_only {
        "SELECT state FROM routine_sessions WHERE job = ?1 AND active = 1 ORDER BY rowid DESC LIMIT 1"
    } else {
        "SELECT state FROM routine_sessions WHERE job = ?1 ORDER BY rowid DESC LIMIT 1"
    };
    let raw = super::executions::run_db(data_dir, |db| {
        let state = db
            .query_row(query, [job], |row| row.get::<_, String>(0))
            .optional()?;
        Ok(state)
    })?;
    raw.map(|state| parse_state(&state)).transpose()
}

pub fn active_routine_session(
    data_dir: &Path,
    job: &str,
) -> Result<Option<RoutineSession>, RoutineError> {
    latest_routine_session(data_dir, job, true)
}

pub fn notification_session(
    data_dir: &Path,
    job: &str,
    marker: &NotificationMarker,
) -> Result<Option<RoutineSession>, RoutineError> {
    let raw = super::executions::run_db(data_dir, |db| {
        let state = db
            .query_row(
                "SELECT state FROM routine_sessions WHERE job = ?1
                 AND json_extract(state, '$.notification.id') = ?2
                 AND json_extract(state, '$.notification.revision') = ?3
                 ORDER BY rowid DESC LIMIT 1",
                params![job, marker.id, marker.revision],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        Ok(state)
    })?;
    raw.map(|state| parse_state(&state)).transpose()
}

pub fn list_active_routine_sessions(data_dir: &Path) -> Result<Vec<RoutineSession>, RoutineError> {
    let rows = super::executions::run_db(data_dir, |db| {
        let mut statement =
            db.prepare("SELECT state FROM routine_sessions WHERE active = 1 ORDER BY rowid")?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })?;
    rows.iter().map(|state| parse_state(state)).collect()
}

pub fn save_routine_session(data_dir: &Path, session: &RoutineSession) -> Result<(), RoutineError> {
    let state = serde_json::to_string(session)?;
    let active = i64::from(session.phase != RoutinePhase::Complete);
    super::executions::run_db(data_dir, |db| {
        db.execute(
            "INSERT INTO routine_sessions(id, job, state, active) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET state = excluded.state, active = excluded.active",
            params![session.id, session.job, state, active],
        )?;
        Ok(())
    })
}

pub fn begin_routine_session(
    data_dir: &Path,
    job: &str,
    definition: Option<RoutineJob>,
    origin: &str,
    notification: Option<NotificationMarker>,
) -> Result<RoutineSession, RoutineError> {
    let session = RoutineSession::new(
        format!("routine-{}", random_uuid()),
        job,
        definition,
        origin,
        notification,
    );
    save_routine_session(data_dir, &session)?;
    Ok(session)
}

fn manual_runs() -> MutexGuard<'static, Option<HashSet<String>>> {
    MANUAL_RUNS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn manual_key(data_dir: &Path, job: &str) -> String {
    let abs = crate::memory::path_util::absolute(data_dir);
    format!("{}\0{job}", abs.to_string_lossy())
}

pub fn manual_routine_running(data_dir: &Path, job: &str) -> bool {
    manual_runs()
        .as_ref()
        .is_some_and(|runs| runs.contains(&manual_key(data_dir, job)))
}

pub fn start_manual_routine(data_dir: &Path, job: &str) -> bool {
    let key = manual_key(data_dir, job);
    let mut guard = manual_runs();
    let runs = guard.get_or_insert_with(HashSet::new);
    runs.insert(key)
}

pub fn end_manual_routine(data_dir: &Path, job: &str) {
    let key = manual_key(data_dir, job);
    if let Some(runs) = manual_runs().as_mut() {
        runs.remove(&key);
    }
}

pub fn save_routine_call(
    data_dir: &Path,
    session: &mut RoutineSession,
    tool_call_id: &str,
    tool_name: &str,
    input: Value,
) -> Result<(), RoutineError> {
    session.calls.get_or_insert_with(Vec::new).push(SavedCall {
        id: tool_call_id.to_owned(),
        name: tool_name.to_owned(),
        input,
        result: None,
        error: None,
    });
    save_routine_session(data_dir, session)
}

pub fn finish_routine_call(
    data_dir: &Path,
    session: &mut RoutineSession,
    tool_call_id: &str,
    kind: &str,
    output: Option<Value>,
    error: Option<String>,
) -> Result<(), RoutineError> {
    let Some(call) = session
        .calls
        .as_mut()
        .and_then(|calls| calls.iter_mut().find(|call| call.id == tool_call_id))
    else {
        return Ok(());
    };
    if kind == "tool-error" {
        call.error = error;
    } else {
        call.result = Some(output.unwrap_or(Value::Null));
    }
    save_routine_session(data_dir, session)
}

pub type SharedReport = Arc<Mutex<RoutineReport>>;
pub type SharedSession = Arc<Mutex<RoutineSession>>;

/// Hands a run over to the executor and takes back what it recorded, report included.
pub fn lend_session(session: &RoutineSession) -> (SharedSession, SharedReport) {
    (
        Arc::new(Mutex::new(session.clone())),
        Arc::new(Mutex::new(session.report.clone().unwrap_or_default())),
    )
}

pub fn returned_session(session: &SharedSession, report: &SharedReport) -> RoutineSession {
    let mut session = session
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    session.report = Some(
        report
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone(),
    );
    session
}

/// Mirrors a routine notice into a chat transcript; returns false when it could not be written.
pub fn record_routine_turn(data_dir: &Path, agent: &str, content: &str, name: &str) -> bool {
    let Ok(db) = crate::storage::open_db(data_dir) else {
        return false;
    };
    let store = crate::session::SessionStore::open(db);
    let mut message = crate::session::TranscriptMessage::new(
        crate::session::TranscriptRole::User,
        content.to_owned(),
    );
    message.name = Some(name.to_owned());
    store.append_messages(agent, &[message]).is_ok()
}

pub fn read_chat_snapshot(
    data_dir: &Path,
    agent: &str,
    limit: usize,
) -> Vec<super::jobs_message::ConversationEntry> {
    use crate::session::ConversationEntry as Seen;
    crate::session::read_conversation(data_dir, agent, limit as i64)
        .unwrap_or_default()
        .into_iter()
        .map(|entry| match entry {
            Seen::User {
                text,
                attachment,
                at,
            } => super::jobs_message::ConversationEntry {
                media_count: usize::from(attachment.is_some()),
                ..super::jobs_message::ConversationEntry::user(text, at)
            },
            Seen::Message {
                text,
                media,
                at,
                routine,
            } => super::jobs_message::ConversationEntry::message(
                text,
                at,
                routine,
                media.map_or(0, |media| media.len()),
            ),
            Seen::Progress { text, at, .. } => super::jobs_message::ConversationEntry {
                kind: "progress".into(),
                ..super::jobs_message::ConversationEntry::user(text, at)
            },
        })
        .collect()
}
