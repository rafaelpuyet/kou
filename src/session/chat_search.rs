//! Searching the chat event feed with date, text and id filters.
use std::path::{Path, PathBuf};

use chrono::{DateTime, SecondsFormat};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use super::conversation::{ConversationEntry, read_user_attachment};
use super::conversation_history::read_conversation;
use super::store::SessionStore;
use super::types::SessionError;
use crate::storage::{StorageError, open_db};

#[derive(Debug, Clone, Default)]
pub struct ChatSearchInput {
    pub id: Option<i64>,
    pub keyword: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub limit: Option<usize>,
    pub session_id: Option<String>,
}

fn invalid_date_range() -> SessionError {
    SessionError::Storage(StorageError::Schema(
        "Invalid date range: use ISO 8601 dates with a timezone".to_owned(),
    ))
}

fn parse_millis(text: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|value| value.timestamp_millis())
}

fn parse_bound(value: Option<&str>) -> Result<Option<i64>, SessionError> {
    match value {
        None => Ok(None),
        Some(text) => parse_millis(text).map(Some).ok_or_else(invalid_date_range),
    }
}

fn event_at(row: &Value) -> Option<i64> {
    match row.get("at")? {
        Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|value| value as i64)),
        Value::String(text) => parse_millis(text),
        _ => None,
    }
}

fn iso_at(millis: i64) -> Option<String> {
    DateTime::from_timestamp_millis(millis).map(|value| {
        value
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
    })
}

fn row_of(event: Value) -> Option<Value> {
    let kind = event.get("kind").and_then(Value::as_str)?.to_owned();
    match kind.as_str() {
        "user" => {
            let mut object = event.as_object()?.clone();
            if !object.contains_key("attachment") {
                let text = object
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if let Some(parsed) = read_user_attachment(&text) {
                    object.insert("text".to_owned(), Value::String(parsed.text));
                    if let Ok(attachment) = serde_json::to_value(parsed.attachment) {
                        object.insert("attachment".to_owned(), attachment);
                    }
                }
            }
            Some(Value::Object(object))
        }
        "message" | "notice" | "call" | "question" | "view" | "error" => Some(event),
        "approval" => {
            let mut object = event.as_object()?.clone();
            object.remove("details");
            Some(Value::Object(object))
        }
        _ => None,
    }
}

fn matches(row: &Value, from: Option<i64>, to: Option<i64>, keyword: Option<&str>) -> bool {
    let Some(at) = event_at(row) else {
        return false;
    };
    if from.is_some_and(|from| at < from) || to.is_some_and(|to| at > to) {
        return false;
    }
    let Some(keyword) = keyword else {
        return true;
    };
    let searchable = [
        "text",
        "question",
        "options",
        "title",
        "message",
        "todo",
        "attachment",
        "attachments",
        "media",
        "turns",
    ]
    .iter()
    .map(|key| {
        row.as_object()
            .and_then(|object| object.get(*key))
            .cloned()
            .unwrap_or_else(|| Value::String(String::new()))
    })
    .collect::<Vec<_>>();
    serde_json::to_string(&Value::Array(searchable))
        .map(|text| text.to_lowercase().contains(keyword))
        .unwrap_or(false)
}

fn related_reaction(
    db: &Connection,
    row: &Value,
    session: &str,
    other: Option<&str>,
) -> Option<String> {
    let kind = row.get("kind").and_then(Value::as_str)?;
    let related_kind = match kind {
        "question" => "question-done",
        "handoff" => "handoff-done",
        "message" | "user" => "reaction",
        _ => return None,
    };
    let key = if kind == "handoff" {
        row.get("handoffId").and_then(Value::as_str)?.to_owned()
    } else {
        row.get("id")?.to_string()
    };
    let body: Option<String> = db
        .query_row(
            "SELECT body FROM events WHERE kind = ?1 AND ref = ?2 AND session IN (?3, ?4)
             ORDER BY id DESC LIMIT 1",
            params![related_kind, key, session, other],
            |row| row.get(0),
        )
        .optional()
        .ok()?;
    let related: Value = serde_json::from_str(&body?).ok()?;
    if related.get("kind").and_then(Value::as_str) != Some("reaction") {
        return None;
    }
    related
        .get("emoji")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn scope_for(session: &str, default_id: &str) -> (String, Option<String>) {
    (
        session.to_owned(),
        (session == default_id).then(String::new),
    )
}

struct SearchQuery<'a> {
    from: Option<i64>,
    to: Option<i64>,
    keyword: Option<&'a str>,
    by_id: bool,
}

fn enrich(
    db: &Connection,
    event: Value,
    scope: (&str, Option<&str>),
    query: &SearchQuery<'_>,
    rows: &mut Vec<Value>,
) {
    let Some(mut row) = row_of(event) else {
        return;
    };
    if !query.by_id && !matches(&row, query.from, query.to, query.keyword) {
        return;
    }
    if let Some(emoji) = related_reaction(db, &row, scope.0, scope.1)
        && let Some(object) = row.as_object_mut()
    {
        object.insert("reaction".to_owned(), Value::String(emoji));
    }
    rows.push(row);
}

fn search_events(
    path: &Path,
    session: &str,
    default_id: &str,
    input: &ChatSearchInput,
    query: &SearchQuery<'_>,
    limit: usize,
) -> Result<Vec<Value>, SessionError> {
    let db = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(std::time::Duration::from_millis(5000))?;
    let (scope, other) = scope_for(session, default_id);
    let scope_ref = (scope.as_str(), other.as_deref());
    let mut rows: Vec<Value> = Vec::new();
    if let Some(id) = input.id {
        let mut statement =
            db.prepare("SELECT body FROM events WHERE session IN (?1, ?2) AND id = ?3")?;
        let bodies = statement
            .query_map(params![scope, other, id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for body in bodies {
            if rows.len() >= limit {
                break;
            }
            let Ok(event) = serde_json::from_str::<Value>(&body) else {
                continue;
            };
            enrich(&db, event, scope_ref, query, &mut rows);
        }
    } else {
        let page = "SELECT body, json_extract(body, '$.at') AS at, id FROM events
                    INDEXED BY by_time WHERE session = ?";
        let sql = format!("{page} UNION ALL {page} ORDER BY at DESC, id DESC");
        let mut statement = db.prepare(&sql)?;
        let bodies = statement
            .query_map(params![scope, other], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for body in bodies {
            if rows.len() >= limit {
                break;
            }
            let Ok(event) = serde_json::from_str::<Value>(&body) else {
                continue;
            };
            enrich(&db, event, scope_ref, query, &mut rows);
        }
    }
    rows.reverse();
    Ok(rows)
}

fn fallback_rows(
    data_dir: &Path,
    session: &str,
    from: Option<i64>,
    to: Option<i64>,
    keyword: Option<&str>,
    limit: usize,
) -> Result<Vec<Value>, SessionError> {
    let entries = read_conversation(data_dir, session, i64::MAX)?;
    let mut rows = Vec::new();
    for entry in entries {
        let (kind, at, text) = match entry {
            ConversationEntry::User { at, text, .. } => ("user", at, text),
            ConversationEntry::Message { at, text, .. } => ("message", at, text),
            ConversationEntry::Progress { .. } => continue,
        };
        let row = json!({"kind": kind, "at": at, "text": text});
        if matches(&row, from, to, keyword) {
            rows.push(row);
        }
    }
    let keep = limit.min(rows.len());
    Ok(rows.split_off(rows.len() - keep))
}

fn push_row_date(row: &mut Value) -> bool {
    let Some(at) = event_at(row) else {
        return false;
    };
    let Some(iso) = iso_at(at) else {
        return false;
    };
    if let Some(object) = row.as_object_mut() {
        object.insert("at".to_owned(), Value::String(iso));
        true
    } else {
        false
    }
}

fn event_paths(data_dir: &Path) -> (PathBuf, PathBuf) {
    let legacy = data_dir.join("push").join("queue.json");
    let sqlite = legacy.with_extension("sqlite");
    (legacy, sqlite)
}

pub fn search_chat(data_dir: &Path, input: &ChatSearchInput) -> Result<Vec<Value>, SessionError> {
    let from = parse_bound(input.from.as_deref())?;
    let to = parse_bound(input.to.as_deref())?;
    if let (Some(from), Some(to)) = (from, to)
        && from > to
    {
        return Err(invalid_date_range());
    }
    let store = SessionStore::open(open_db(data_dir)?);
    let default_id = store.default_session_id()?;
    let session_id = input
        .session_id
        .clone()
        .unwrap_or_else(|| default_id.clone());
    let keyword = input
        .keyword
        .as_deref()
        .map(|value| value.trim().to_lowercase())
        .filter(|value| !value.is_empty());
    let limit = input.limit.unwrap_or(20);
    let (legacy, sqlite) = event_paths(data_dir);
    let query = SearchQuery {
        from,
        to,
        keyword: keyword.as_deref(),
        by_id: input.id.is_some(),
    };
    let mut rows = if sqlite.exists() || legacy.exists() {
        if !sqlite.exists() {
            let _ = crate::gateway::EventStore::open(&legacy);
        }
        search_events(&sqlite, &session_id, &default_id, input, &query, limit)?
    } else if input.id.is_none() {
        fallback_rows(data_dir, &session_id, from, to, keyword.as_deref(), limit)?
    } else {
        Vec::new()
    };
    rows.retain_mut(push_row_date);
    Ok(rows)
}
