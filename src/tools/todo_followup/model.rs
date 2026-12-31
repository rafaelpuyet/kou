//! State store and timing helpers for todo follow-up.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::atomic::write_atomic;
use crate::session::{LEGACY_SESSION_ID, SessionStore};
use crate::storage::open_db;

pub const TODO_FOLLOWUP_MESSAGE_NAME: &str = "todo_followup";
pub const TODO_FOLLOWUP_DEFAULT_MS: i64 = 30 * 60_000;
pub const TODO_FOLLOWUP_DAILY_MS: i64 = 24 * 60 * 60_000;
pub const TODO_FOLLOWUP_DEADLINE_LEAD_MS: i64 = 20 * 60_000;
pub const TODO_FOLLOWUP_RETRY_BASE_MS: i64 = 30_000;
pub const TODO_FOLLOWUP_RETRY_MAX_MS: i64 = 30 * 60_000;
pub const TODO_FOLLOWUP_INTERVAL_MS: u64 = 60_000;

pub(super) static STATE_LOCK: Mutex<()> = Mutex::new(());
pub(super) static ISO_DATE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^(\d{4})-(\d{2})-(\d{2})$").expect("iso date"));
pub(super) static DMY_DATE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^(\d{2})-(\d{2})-(\d{4})$").expect("dmy date"));

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoFollowupItemState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_success_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_success_updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_next_check_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempts: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_attempt_at: Option<String>,
}

impl TodoFollowupItemState {
    pub(super) fn is_empty(&self) -> bool {
        self.last_success_at.is_none()
            && self.last_success_updated_at.is_none()
            && self.last_checked_next_check_at.is_none()
            && self.attempts.is_none()
            && self.next_attempt_at.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TodoFollowupState {
    pub version: u8,
    pub items: BTreeMap<String, TodoFollowupItemState>,
}

impl Default for TodoFollowupState {
    fn default() -> Self {
        TodoFollowupState {
            version: 1,
            items: BTreeMap::new(),
        }
    }
}

pub fn todo_followup_state_file(data_dir: &Path) -> PathBuf {
    data_dir.join("todo").join("followup-state.json")
}

pub fn todo_followup_notice(ids: &[String]) -> String {
    format!(
        "Review these open todo items and continue their progress: {}. Open them with todo get before acting.",
        ids.join(", ")
    )
}

pub fn todo_followup_retry_delay(attempts: u32) -> i64 {
    let exponent = attempts.saturating_sub(1).min(6);
    TODO_FOLLOWUP_RETRY_MAX_MS.min(TODO_FOLLOWUP_RETRY_BASE_MS * (1_i64 << exponent))
}

pub fn parse_iso_timestamp(value: Option<&str>) -> Option<i64> {
    let raw = value?.trim();
    if raw.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|parsed| parsed.timestamp_millis())
}

pub(super) fn iso_of(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn string_field(source: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    source
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

pub fn parse_state(raw: &str) -> TodoFollowupState {
    let Ok(Value::Object(data)) = serde_json::from_str::<Value>(raw) else {
        return TodoFollowupState::default();
    };
    let mut out = TodoFollowupState::default();
    let Some(Value::Object(items)) = data.get("items") else {
        return out;
    };
    for (id, value) in items {
        let Some(source) = value.as_object() else {
            continue;
        };
        let entry = TodoFollowupItemState {
            last_success_at: string_field(source, "lastSuccessAt"),
            last_success_updated_at: string_field(source, "lastSuccessUpdatedAt"),
            last_checked_next_check_at: string_field(source, "lastCheckedNextCheckAt"),
            attempts: source
                .get("attempts")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite() && *value > 0.0)
                .map(|value| value.floor() as u32),
            next_attempt_at: string_field(source, "nextAttemptAt"),
        };
        if !entry.is_empty() {
            out.items.insert(id.clone(), entry);
        }
    }
    out
}

pub(super) fn read_state(path: &Path) -> TodoFollowupState {
    match std::fs::read_to_string(path) {
        Ok(raw) => parse_state(&raw),
        Err(_) => TodoFollowupState::default(),
    }
}

pub(super) fn write_state(path: &Path, state: &TodoFollowupState) -> std::io::Result<()> {
    let body = serde_json::to_string_pretty(state)
        .map_err(|error| std::io::Error::other(error.to_string()))?;
    write_atomic(path, &format!("{body}\n"))
}

pub fn load_todo_followup_state(data_dir: &Path) -> TodoFollowupState {
    let _guard = STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    read_state(&todo_followup_state_file(data_dir))
}

pub fn save_todo_followup_state(data_dir: &Path, state: &TodoFollowupState) -> std::io::Result<()> {
    let _guard = STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    write_state(&todo_followup_state_file(data_dir), state)
}

pub(super) fn default_session_id(data_dir: &Path) -> String {
    let Ok(db) = open_db(data_dir) else {
        return LEGACY_SESSION_ID.to_owned();
    };
    SessionStore::open(db)
        .default_session_id()
        .unwrap_or_else(|_| LEGACY_SESSION_ID.to_owned())
}

pub(super) fn session_exists(data_dir: &Path, session_id: &str) -> bool {
    let Ok(db) = open_db(data_dir) else {
        return false;
    };
    SessionStore::open(db)
        .session(session_id)
        .ok()
        .flatten()
        .is_some()
}
