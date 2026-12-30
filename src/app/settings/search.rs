//! Persisted semantic search choices and telemetry state.
use std::path::Path;

use serde_json::Value;

use super::store::{
    EmbedderChoice, SearchChoice, path_for, read_object, read_object_to_update, write_object,
};
use crate::telemetry::{read_telemetry_state as read_state, write_telemetry_state as write_state};

pub use crate::telemetry::TelemetryState;
fn read_search_entry(raw: Option<&Value>, allowed: &[&str]) -> Option<EmbedderChoice> {
    let entry = raw?.as_object()?;
    let mut out = EmbedderChoice::default();
    if let Some(provider) = entry
        .get("provider")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_lowercase())
        .filter(|value| allowed.contains(&value.as_str()))
    {
        out.provider = Some(provider);
    }
    if let Some(value) = entry.get("baseUrl").and_then(Value::as_str) {
        out.base_url = Some(value.trim().to_owned());
    }
    if let Some(value) = entry.get("model").and_then(Value::as_str) {
        out.model = Some(value.trim().to_owned());
    }
    if let Some(value) = entry
        .get("apiKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        out.api_key = Some(value.to_owned());
    }
    (out != EmbedderChoice::default()).then_some(out)
}

pub fn read_search_choice(data_dir: &Path) -> SearchChoice {
    let raw = read_object(&path_for(data_dir, "search.json"));
    SearchChoice {
        embedder: read_search_entry(raw.get("embedder"), &["local", "http"]),
        reranker: read_search_entry(raw.get("reranker"), &["local", "http", "off"]),
    }
}

fn merge_search_entry(current: Option<&Value>, patch: &EmbedderChoice) -> Value {
    let mut merged = current
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(value) = &patch.provider {
        merged.insert("provider".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.base_url {
        merged.insert("baseUrl".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.model {
        merged.insert("model".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.api_key {
        if value.trim().is_empty() {
            merged.remove("apiKey");
        } else {
            merged.insert("apiKey".to_owned(), Value::String(value.trim().to_owned()));
        }
    }
    Value::Object(merged)
}

pub fn write_search_choice(data_dir: &Path, patch: &SearchChoice) {
    let path = path_for(data_dir, "search.json");
    let mut next = read_object_to_update(&path);
    if let Some(patch) = &patch.embedder {
        let merged = merge_search_entry(next.get("embedder"), patch);
        next.insert("embedder".to_owned(), merged);
    }
    if let Some(patch) = &patch.reranker {
        let merged = merge_search_entry(next.get("reranker"), patch);
        next.insert("reranker".to_owned(), merged);
    }
    let has_key = |entry: Option<&Value>| {
        entry
            .and_then(Value::as_object)
            .is_some_and(|entry| entry.get("apiKey").is_some_and(Value::is_string))
    };
    let secret = has_key(next.get("embedder")) || has_key(next.get("reranker"));
    let _ = write_object(&path, &next, secret);
}

pub fn read_telemetry_state(data_dir: &Path) -> TelemetryState {
    read_state(data_dir)
}

pub fn write_telemetry_state(data_dir: &Path, state: &TelemetryState) -> std::io::Result<()> {
    write_state(data_dir, state)
}
