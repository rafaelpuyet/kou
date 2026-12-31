use std::fs;
use std::path::{Path, PathBuf};

use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::atomic::write_atomic;

#[derive(Debug, thiserror::Error)]
pub enum TodoError {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Corrupted(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_check_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TodoStore {
    pub next_id: i64,
    pub items: Vec<TodoItem>,
}

impl Default for TodoStore {
    fn default() -> Self {
        TodoStore {
            next_id: 1,
            items: Vec::new(),
        }
    }
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn todo_items_file(data_dir: &Path) -> PathBuf {
    data_dir.join("todo").join("items.json")
}

fn string_field(object: &serde_json::Map<String, Value>, name: &str) -> Option<String> {
    object
        .get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned)
}

fn normalize_item(value: &Value, now: &str) -> Option<TodoItem> {
    let object = value.as_object()?;
    let id = object.get("id")?.as_str()?.to_owned();
    let title = string_field(object, "title")?;
    Some(TodoItem {
        id,
        title,
        content: string_field(object, "content"),
        context: string_field(object, "context"),
        due: string_field(object, "due"),
        next_check_at: string_field(object, "nextCheckAt"),
        session_id: string_field(object, "sessionId"),
        record: string_field(object, "record"),
        created_at: string_field(object, "createdAt").unwrap_or_else(|| now.to_owned()),
        updated_at: string_field(object, "updatedAt").unwrap_or_else(|| now.to_owned()),
    })
}

/// Reads the stored shape, keeping valid entries and skipping malformed or duplicate ones.
pub fn parse_todo_json(raw: &str) -> Result<TodoStore, TodoError> {
    let data: Value = serde_json::from_str(raw)
        .map_err(|_| TodoError::Corrupted("items.json corrupted: invalid JSON".to_owned()))?;
    let Some(object) = data.as_object() else {
        return Err(TodoError::Corrupted(
            "items.json corrupted: expected object".to_owned(),
        ));
    };
    let next_id = object
        .get("next_id")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .map(|value| (value.floor() as i64).max(1))
        .unwrap_or(1);
    let now = now_iso();
    let mut seen = std::collections::HashSet::new();
    let mut items = Vec::new();
    for entry in object
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(item) = normalize_item(entry, &now) else {
            continue;
        };
        if item.id.is_empty() || !seen.insert(item.id.clone()) {
            continue;
        }
        items.push(item);
    }
    Ok(TodoStore { next_id, items })
}

fn ensure_todo_file(data_dir: &Path) -> Result<PathBuf, TodoError> {
    let path = todo_items_file(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    if !path.exists() {
        let empty = serde_json::to_string_pretty(&TodoStore::default())
            .map_err(|error| TodoError::Corrupted(error.to_string()))?;
        write_atomic(&path, &format!("{empty}\n"))?;
    }
    Ok(path)
}

pub fn load_todo_items(data_dir: &Path) -> Result<TodoStore, TodoError> {
    let path = ensure_todo_file(data_dir)?;
    let raw = fs::read_to_string(path)?;
    parse_todo_json(&raw)
}

pub fn save_todo_items(data_dir: &Path, store: &TodoStore) -> Result<(), TodoError> {
    let path = todo_items_file(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let serialized = serde_json::to_string_pretty(store)
        .map_err(|error| TodoError::Corrupted(error.to_string()))?;
    write_atomic(&path, &format!("{serialized}\n"))?;
    Ok(())
}

fn comparable_date(date: &str) -> String {
    let trimmed = date.trim();
    let bytes = trimmed.as_bytes();
    let dmy = bytes.len() == 10
        && bytes[2] == b'-'
        && bytes[5] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| matches!(index, 2 | 5) || byte.is_ascii_digit());
    if dmy {
        format!("{}-{}-{}", &trimmed[6..10], &trimmed[3..5], &trimmed[0..2])
    } else {
        trimmed.to_owned()
    }
}

/// Items filtered by due date and without the append-only context, as the list action returns.
pub fn list_todo_items(items: &[TodoItem], due: Option<&str>) -> Vec<TodoItem> {
    let before = due.map(comparable_date).unwrap_or_default();
    items
        .iter()
        .filter(|item| {
            before.is_empty()
                || item
                    .due
                    .as_deref()
                    .is_some_and(|item_due| comparable_date(item_due) <= before)
        })
        .map(|item| {
            let mut listed = item.clone();
            listed.context = None;
            listed
        })
        .collect()
}
