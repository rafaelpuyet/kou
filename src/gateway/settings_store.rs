//! Persistence of live settings patches into the per-section JSON files.
use std::fs;
use std::path::Path;

use serde_json::{Map, Value, json};

use super::settings_validate::{
    MemoryEntryPatch, MemoryPatch, SettingsPatch, SttPatch, VoicePatch,
};
use crate::atomic::write_atomic;
use crate::telemetry::{read_telemetry_state, write_telemetry_state};

pub(crate) fn read_object(path: &Path) -> Map<String, Value> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Map::new();
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default()
}

fn write_object(path: &Path, object: &Map<String, Value>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let text = serde_json::to_string_pretty(&Value::Object(object.clone()))
        .map_err(|error| error.to_string())?;
    write_atomic(path, &text).map_err(|error| error.to_string())
}

fn file(data_dir: &Path, name: &str) -> std::path::PathBuf {
    data_dir.join(name)
}

fn apply_voice(dir: &Path, patch: &VoicePatch) -> Result<(), String> {
    let path = file(dir, "voice.json");
    let mut raw = read_object(&path);
    if let Some(provider) = &patch.provider {
        raw.insert("provider".to_owned(), Value::String(provider.clone()));
    }
    if let Some(voice) = &patch.voice {
        raw.insert("voice".to_owned(), Value::String(voice.clone()));
    }
    if let Some(language) = &patch.language {
        raw.insert("language".to_owned(), Value::String(language.clone()));
    }
    if let Some(speed) = patch.speed {
        raw.insert("speed".to_owned(), json!(speed));
    }
    if let Some(engines) = &patch.engines {
        let mut providers = raw
            .get("providers")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (name, value) in engines {
            providers.insert(name.clone(), value.clone());
        }
        raw.insert("providers".to_owned(), Value::Object(providers));
    }
    if let Some(openai) = &patch.openai {
        let mut merged = raw
            .get("openai")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if let Some(value) = &openai.base_url {
            merged.insert("baseUrl".to_owned(), Value::String(value.clone()));
        }
        if let Some(value) = &openai.model {
            merged.insert("model".to_owned(), Value::String(value.clone()));
        }
        if let Some(value) = &openai.voice {
            merged.insert("voice".to_owned(), Value::String(value.clone()));
        }
        if let Some(value) = &openai.format {
            merged.insert("format".to_owned(), Value::String(value.clone()));
        }
        if let Some(value) = &openai.api_key {
            if value.trim().is_empty() {
                merged.remove("apiKey");
            } else {
                merged.insert("apiKey".to_owned(), Value::String(value.trim().to_owned()));
            }
        }
        raw.insert("openai".to_owned(), Value::Object(merged));
    }
    write_object(&path, &raw)
}

fn apply_stt(dir: &Path, patch: &SttPatch) -> Result<(), String> {
    let path = file(dir, "stt.json");
    let mut raw = read_object(&path);
    if let Some(value) = &patch.provider {
        raw.insert("provider".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.language {
        raw.insert("language".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.model {
        raw.insert("model".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.base_url {
        raw.insert("baseUrl".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.api_key {
        if value.trim().is_empty() {
            raw.remove("apiKey");
        } else {
            raw.insert("apiKey".to_owned(), Value::String(value.trim().to_owned()));
        }
    }
    write_object(&path, &raw)
}

fn merge_memory_entry(current: Option<&Value>, patch: &MemoryEntryPatch) -> Value {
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

fn apply_memory(dir: &Path, patch: &MemoryPatch) -> Result<(), String> {
    let path = file(dir, "search.json");
    let mut raw = read_object(&path);
    if let Some(patch) = &patch.embedder {
        let merged = merge_memory_entry(raw.get("embedder"), patch);
        raw.insert("embedder".to_owned(), merged);
    }
    if let Some(patch) = &patch.reranker {
        let merged = merge_memory_entry(raw.get("reranker"), patch);
        raw.insert("reranker".to_owned(), merged);
    }
    write_object(&path, &raw)
}

pub(crate) fn apply(dir: &Path, patch: SettingsPatch) -> Result<(), String> {
    if let Some(voice) = &patch.voice {
        apply_voice(dir, voice)?;
    }
    if let Some(stt) = &patch.stt {
        apply_stt(dir, stt)?;
    }
    if let Some(memory) = &patch.memory {
        apply_memory(dir, memory)?;
    }
    if let Some(threshold) = patch.compaction_threshold {
        let path = file(dir, "tuning.json");
        let mut raw = read_object(&path);
        raw.insert("compactionThreshold".to_owned(), json!(threshold));
        write_object(&path, &raw)?;
    }
    if let Some(enabled) = patch.telemetry {
        let mut state = read_telemetry_state(dir);
        state.enabled = enabled;
        write_telemetry_state(dir, &state).map_err(|error| error.to_string())?;
    }
    Ok(())
}
