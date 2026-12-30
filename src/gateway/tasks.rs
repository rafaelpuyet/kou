//! `GET /todos`: the task list from `<dataDir>/todo/items.json`, tolerant of missing or partial
//! stores and filtered by due date.
use std::fs;
use std::path::Path;
use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use kou_protocol::{TodoSummary, TodosResponse};
use serde_json::Value;

use super::http;
use super::router::{GatewayState, is_authorized, query_pairs};

fn comparable_date(value: &str) -> String {
    let trimmed = value.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() == 10 && bytes[2] == b'-' && bytes[5] == b'-' {
        return format!("{}-{}-{}", &trimmed[6..10], &trimmed[3..5], &trimmed[0..2]);
    }
    trimmed.to_owned()
}

fn strings_field(object: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn load_todos(data_dir: &Path, due: Option<&str>) -> Vec<TodoSummary> {
    let Ok(raw) = fs::read_to_string(data_dir.join("todo").join("items.json")) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(items) = value.get("items").and_then(Value::as_array) else {
        return Vec::new();
    };
    let before = due.map(comparable_date).unwrap_or_default();
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for item in items {
        let Some(object) = item.as_object() else {
            continue;
        };
        let Some(id) = strings_field(object, "id") else {
            continue;
        };
        let Some(title) = strings_field(object, "title") else {
            continue;
        };
        if !seen.insert(id.clone()) {
            continue;
        }
        let due_value = strings_field(object, "due");
        if !before.is_empty()
            && due_value
                .as_deref()
                .is_none_or(|value| comparable_date(value) > before)
        {
            continue;
        }
        out.push(TodoSummary {
            id,
            title,
            content: strings_field(object, "content"),
            due: due_value,
            session_id: strings_field(object, "sessionId"),
        });
    }
    out
}

pub async fn todos(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let due = query_pairs(&uri)
        .into_iter()
        .find_map(|(key, value)| (key == "due").then_some(value));
    let items = state
        .data_dir
        .as_deref()
        .map(|dir| load_todos(dir, due.as_deref()))
        .unwrap_or_default();
    http::json(StatusCode::OK, TodosResponse { items })
}
