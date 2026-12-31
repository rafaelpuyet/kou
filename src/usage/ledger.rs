//! Append-only local usage ledger (`usage.jsonl`). Writes never fail a turn and reads skip
//! corrupt or torn lines without hiding the rest of the file.
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Datelike, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const USAGE_FILE: &str = "usage.jsonl";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageOrigin {
    Chat,
    Routine,
    Subagent,
    System,
}

impl UsageOrigin {
    pub const ALL: [UsageOrigin; 4] = [
        UsageOrigin::Chat,
        UsageOrigin::Routine,
        UsageOrigin::Subagent,
        UsageOrigin::System,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageOutcome {
    Ok,
    Error,
    Aborted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEntry {
    pub at: String,
    pub day: String,
    pub origin: UsageOrigin,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routine_name: Option<String>,
    pub provider: String,
    pub model: String,
    pub outcome: UsageOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_class: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub requests: u64,
    pub ok: u64,
    pub failed: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageDelta {
    pub entries: Vec<UsageEntry>,
    pub next_offset: u64,
    pub start_offset: u64,
}

pub fn usage_path(data_dir: &Path) -> PathBuf {
    data_dir.join(USAGE_FILE)
}

pub fn local_day<Tz: TimeZone>(date: &DateTime<Tz>) -> String
where
    Tz::Offset: std::fmt::Display,
{
    format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day())
}

pub fn local_day_now() -> String {
    crate::config::clock::local_ymd_now()
}

fn valid_day(text: &str) -> bool {
    text.len() == 10
        && text.bytes().enumerate().all(|(index, byte)| match index {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        })
}

fn token(value: Option<&Value>) -> u64 {
    let Some(Value::Number(number)) = value else {
        return 0;
    };
    if let Some(integer) = number.as_u64() {
        return integer;
    }
    let rounded = number.as_f64().unwrap_or(0.0);
    if rounded.is_finite() && rounded > 0.0 {
        rounded.round().min(u64::MAX as f64) as u64
    } else {
        0
    }
}

fn trimmed_text(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

fn parse_entry(raw: Value) -> Option<UsageEntry> {
    let Value::Object(record) = raw else {
        return None;
    };
    let at = record
        .get("at")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let raw_day = record.get("day").and_then(Value::as_str).unwrap_or("");
    let mut day = if valid_day(raw_day) {
        raw_day.to_owned()
    } else {
        String::new()
    };
    if day.is_empty()
        && !at.is_empty()
        && let Ok(parsed) = DateTime::parse_from_rfc3339(&at)
    {
        day = crate::config::clock::local_ymd_of(parsed.with_timezone(&chrono::Utc));
    }
    if day.is_empty() {
        return None;
    }
    let origin = match record.get("origin").and_then(Value::as_str) {
        Some("chat") => UsageOrigin::Chat,
        Some("routine") => UsageOrigin::Routine,
        Some("subagent") => UsageOrigin::Subagent,
        _ => UsageOrigin::System,
    };
    let outcome = match record.get("outcome").and_then(Value::as_str) {
        Some("ok") => UsageOutcome::Ok,
        Some("aborted") => UsageOutcome::Aborted,
        _ => UsageOutcome::Error,
    };
    let error_class = trimmed_text(record.get("errorClass"))
        .map(|text| text.chars().take(32).collect::<String>());
    let provider = record
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let model = record
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    Some(UsageEntry {
        at,
        day,
        origin,
        session_id: trimmed_text(record.get("sessionId")),
        routine_name: trimmed_text(record.get("routineName")),
        provider,
        model,
        outcome,
        error_class: if outcome == UsageOutcome::Ok {
            None
        } else {
            error_class
        },
        input_tokens: token(record.get("inputTokens")),
        output_tokens: token(record.get("outputTokens")),
        cache_read_tokens: token(record.get("cacheReadTokens")),
        cache_write_tokens: token(record.get("cacheWriteTokens")),
    })
}

fn parse_lines(text: &str) -> Vec<UsageEntry> {
    text.lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(parse_entry)
        .collect()
}

/// Appends one line with a single write. Errors are logged and never fail the request.
pub fn append_usage(data_dir: &Path, entry: &UsageEntry) {
    if let Err(error) = try_append_usage(data_dir, entry) {
        crate::log_warn!("[usage] could not append entry: {error}");
    }
}

fn try_append_usage(data_dir: &Path, entry: &UsageEntry) -> std::io::Result<()> {
    let path = usage_path(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut line = serde_json::to_string(entry).map_err(std::io::Error::other)?;
    line.push('\n');
    let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
    file.write_all(line.as_bytes())
}

pub fn read_usage_entries(data_dir: &Path) -> Vec<UsageEntry> {
    match fs::read(usage_path(data_dir)) {
        Ok(bytes) => parse_lines(&String::from_utf8_lossy(&bytes)),
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                crate::log_warn!("[usage] could not read ledger: {error}");
            }
            Vec::new()
        }
    }
}

/// Reads complete lines appended after a byte offset and returns the next offset.
pub fn read_usage_since(data_dir: &Path, offset: u64) -> UsageDelta {
    let bytes = match fs::read(usage_path(data_dir)) {
        Ok(bytes) => bytes,
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                crate::log_warn!("[usage] could not read ledger: {error}");
            }
            return UsageDelta {
                entries: Vec::new(),
                next_offset: 0,
                start_offset: 0,
            };
        }
    };
    let start = if offset > 0 && offset <= bytes.len() as u64 {
        offset as usize
    } else {
        0
    };
    let slice = &bytes[start..];
    let Some(last_newline) = slice.iter().rposition(|byte| *byte == b'\n') else {
        return UsageDelta {
            entries: Vec::new(),
            next_offset: start as u64,
            start_offset: start as u64,
        };
    };
    let complete = &slice[..=last_newline];
    UsageDelta {
        entries: parse_lines(&String::from_utf8_lossy(complete)),
        next_offset: (start + complete.len()) as u64,
        start_offset: start as u64,
    }
}
