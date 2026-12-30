//! Per-section settings files under the data folder: voice, transcription, tuning and search.
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceEngineChoice {
    pub command: String,
    pub args: Vec<String>,
    pub format: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceOpenAiChoice {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceChoice {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub providers: Option<BTreeMap<String, VoiceEngineChoice>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub openai: Option<VoiceOpenAiChoice>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SttChoice {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct TuningChoice {
    pub compaction_threshold: Option<f64>,
    /// Outer `None` = absent, `Some(None)` = explicit `null` clearing the override.
    pub context_window: Option<Option<u64>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedderChoice {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
}

pub type RerankerChoice = EmbedderChoice;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchChoice {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embedder: Option<EmbedderChoice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reranker: Option<RerankerChoice>,
}

pub(super) fn path_for(data_dir: &Path, name: &str) -> PathBuf {
    data_dir.join(name)
}

pub(super) fn read_object(path: &Path) -> Map<String, Value> {
    let Ok(text) = fs::read_to_string(path) else {
        return Map::new();
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

pub(super) fn read_object_to_update(path: &Path) -> Map<String, Value> {
    let Ok(text) = fs::read_to_string(path) else {
        return Map::new();
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => map,
        _ => {
            let mut backup = path.as_os_str().to_os_string();
            backup.push(".invalid.bak");
            let _ = fs::copy(path, PathBuf::from(backup));
            Map::new()
        }
    }
}

pub(super) fn write_object(
    path: &Path,
    value: &Map<String, Value>,
    secret: bool,
) -> std::io::Result<()> {
    let text = serde_json::to_string_pretty(&Value::Object(value.clone()))
        .map_err(std::io::Error::other)?;
    crate::atomic::write_atomic(path, &text)?;
    #[cfg(unix)]
    if secret {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = secret;
    Ok(())
}

fn legacy_voice_style(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 2 && (bytes[0] == b'F' || bytes[0] == b'M') && (b'1'..=b'5').contains(&bytes[1])
}

fn migrate_legacy_voice(path: &Path, raw: Map<String, Value>) -> Map<String, Value> {
    if raw.get("provider").and_then(Value::as_str) != Some("supertonic") {
        return raw;
    }
    let mut next = raw.clone();
    next.insert("provider".to_owned(), Value::String("phonon".to_owned()));
    if next
        .get("voice")
        .and_then(Value::as_str)
        .is_some_and(|voice| legacy_voice_style(voice.trim()))
    {
        next.insert("voice".to_owned(), Value::String(String::new()));
    }
    next.insert("speed".to_owned(), json!(1));
    let mut backup = path.as_os_str().to_os_string();
    backup.push(".bak");
    let backup = PathBuf::from(backup);
    let result = (|| -> std::io::Result<()> {
        if !backup.exists() {
            fs::copy(path, &backup)?;
        }
        let has_key = next
            .get("openai")
            .and_then(Value::as_object)
            .is_some_and(|openai| openai.get("apiKey").is_some_and(Value::is_string));
        write_object(path, &next, has_key)
    })();
    if result.is_err() {
        if backup.exists() {
            let _ = fs::copy(&backup, path);
        }
        return raw;
    }
    next
}

fn text_field(raw: &Map<String, Value>, key: &str) -> Option<String> {
    raw.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .map(str::to_owned)
}

pub fn read_voice_choice(data_dir: &Path) -> VoiceChoice {
    let path = path_for(data_dir, "voice.json");
    let raw = migrate_legacy_voice(&path, read_object(&path));
    let mut out = VoiceChoice::default();
    if let Some(provider) = text_field(&raw, "provider").filter(|value| !value.is_empty()) {
        out.provider = Some(provider);
    }
    if let Some(voice) = raw.get("voice").and_then(Value::as_str) {
        out.voice = Some(voice.trim().to_owned());
    }
    if let Some(language) = text_field(&raw, "language").filter(|value| !value.is_empty()) {
        out.language = Some(language);
    }
    if let Some(speed) = raw
        .get("speed")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
    {
        out.speed = Some(speed);
    }
    if let Some(providers) = raw.get("providers").and_then(Value::as_object) {
        let mut engines = BTreeMap::new();
        for (name, value) in providers {
            let Some(entry) = value.as_object() else {
                continue;
            };
            let engine_name = name.trim();
            if engine_name.is_empty() {
                continue;
            }
            let command = entry
                .get("command")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if command.is_empty() {
                continue;
            }
            let args = entry
                .get("args")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let format = if entry.get("format").and_then(Value::as_str) == Some("mp3") {
                "mp3"
            } else {
                "wav"
            };
            engines.insert(
                engine_name.to_owned(),
                VoiceEngineChoice {
                    command: command.to_owned(),
                    args,
                    format: format.to_owned(),
                },
            );
        }
        if !engines.is_empty() {
            out.providers = Some(engines);
        }
    }
    if let Some(entry) = raw.get("openai").and_then(Value::as_object) {
        let mut remote = VoiceOpenAiChoice::default();
        if let Some(value) = entry.get("baseUrl").and_then(Value::as_str) {
            remote.base_url = Some(value.trim().to_owned());
        }
        if let Some(value) = entry
            .get("apiKey")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            remote.api_key = Some(value.to_owned());
        }
        if let Some(value) = entry.get("model").and_then(Value::as_str) {
            remote.model = Some(value.trim().to_owned());
        }
        if let Some(value) = entry.get("voice").and_then(Value::as_str) {
            remote.voice = Some(value.trim().to_owned());
        }
        if let Some(value) = entry
            .get("format")
            .and_then(Value::as_str)
            .filter(|value| *value == "mp3" || *value == "wav")
        {
            remote.format = Some(value.to_owned());
        }
        if remote != VoiceOpenAiChoice::default() {
            out.openai = Some(remote);
        }
    }
    out
}

pub fn write_voice_choice(data_dir: &Path, patch: &VoiceChoice) {
    let path = path_for(data_dir, "voice.json");
    let mut next = read_object_to_update(&path);
    if let Some(value) = &patch.provider {
        next.insert("provider".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.voice {
        next.insert("voice".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.language {
        next.insert("language".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = patch.speed {
        next.insert("speed".to_owned(), json!(value));
    }
    if let Some(providers) = &patch.providers {
        let mut current = next
            .get("providers")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (name, engine) in providers {
            current.insert(
                name.clone(),
                serde_json::to_value(engine).unwrap_or(Value::Null),
            );
        }
        next.insert("providers".to_owned(), Value::Object(current));
    }
    if let Some(openai) = &patch.openai {
        let mut merged = next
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
        next.insert("openai".to_owned(), Value::Object(merged));
    }
    let has_key = next
        .get("openai")
        .and_then(Value::as_object)
        .is_some_and(|openai| openai.get("apiKey").is_some_and(Value::is_string));
    let _ = write_object(&path, &next, has_key);
}

pub fn read_stt_choice(data_dir: &Path) -> SttChoice {
    let raw = read_object(&path_for(data_dir, "stt.json"));
    let mut out = SttChoice::default();
    if let Some(provider) = text_field(&raw, "provider").filter(|value| !value.is_empty()) {
        out.provider = Some(provider);
    }
    out.language = raw
        .get("language")
        .and_then(Value::as_str)
        .map(|v| v.trim().to_owned());
    out.model = raw
        .get("model")
        .and_then(Value::as_str)
        .map(|v| v.trim().to_owned());
    out.base_url = raw
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(|v| v.trim().to_owned());
    out.api_key = raw
        .get("apiKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned);
    out
}

pub fn write_stt_choice(data_dir: &Path, patch: &SttChoice) {
    let path = path_for(data_dir, "stt.json");
    let mut next = read_object_to_update(&path);
    if let Some(value) = &patch.provider {
        next.insert("provider".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.language {
        next.insert("language".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.model {
        next.insert("model".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.base_url {
        next.insert("baseUrl".to_owned(), Value::String(value.clone()));
    }
    if let Some(value) = &patch.api_key {
        if value.trim().is_empty() {
            next.remove("apiKey");
        } else {
            next.insert("apiKey".to_owned(), Value::String(value.trim().to_owned()));
        }
    }
    let _ = write_object(&path, &next, true);
}

pub fn read_tuning_choice(data_dir: &Path) -> TuningChoice {
    let raw = read_object(&path_for(data_dir, "tuning.json"));
    let mut out = TuningChoice::default();
    if let Some(value) = raw
        .get("compactionThreshold")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
    {
        out.compaction_threshold = Some(value);
    }
    match raw.get("contextWindow") {
        Some(Value::Null) => out.context_window = Some(None),
        Some(value) => {
            if let Some(number) = value.as_f64().filter(|value| value.is_finite()) {
                out.context_window = Some(Some(number.floor().max(0.0) as u64));
            }
        }
        None => {}
    }
    out
}

pub fn write_tuning_choice(data_dir: &Path, patch: &TuningChoice) {
    let path = path_for(data_dir, "tuning.json");
    let mut next = read_object_to_update(&path);
    if let Some(value) = patch.compaction_threshold {
        next.insert("compactionThreshold".to_owned(), json!(value));
    }
    if let Some(value) = patch.context_window {
        next.insert(
            "contextWindow".to_owned(),
            value.map_or(Value::Null, |tokens| json!(tokens)),
        );
    }
    let _ = write_object(&path, &next, false);
}

pub use super::search::{
    TelemetryState, read_search_choice, read_telemetry_state, write_search_choice,
    write_telemetry_state,
};
