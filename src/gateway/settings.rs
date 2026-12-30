//! Live settings snapshot and patch: voice, stt, memory, compaction threshold and telemetry.
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use serde_json::{Map, Value, json};

use super::http;
use super::router::{GatewayState, is_authorized};
use super::settings_memory::memory_snapshot;
use super::settings_store::{apply, read_object};
use super::settings_validate::{CurrentMemory, CurrentVoice, validate_patch};
use crate::app::settings::read_stt_choice;
use crate::config::{Config, load_config};
use crate::telemetry::read_telemetry_state;
use crate::voice::asr_local::{DEFAULT_STT_MODEL, resolve_local_stt_model};

const DEFAULT_EMBEDDING_MODEL: &str = "onnx-community/Qwen3-Embedding-0.6B-ONNX";
const DEFAULT_RERANKER_MODEL: &str = "onnx-community/Qwen3-Reranker-0.6B-ONNX";

fn data_dir(state: &GatewayState) -> Option<&Path> {
    state.data_dir.as_deref()
}

fn config_for(state: &GatewayState) -> Config {
    state
        .cwd
        .as_ref()
        .and_then(|cwd| load_config(cwd).ok())
        .unwrap_or_default()
}

fn file(data_dir: &Path, name: &str) -> PathBuf {
    data_dir.join(name)
}

fn stt_provider(data_dir: &Path) -> String {
    let choice = read_stt_choice(data_dir);
    let raw = choice
        .provider
        .or_else(|| std::env::var("KOU_STT_PROVIDER").ok())
        .unwrap_or_default();
    let lowered = raw.trim().to_ascii_lowercase();
    if ["local", "openai", "auto"].contains(&lowered.as_str()) {
        lowered
    } else {
        "local".to_owned()
    }
}

fn local_stt_model(data_dir: &Path) -> String {
    if stt_provider(data_dir) != "local" {
        return DEFAULT_STT_MODEL.to_owned();
    }
    let choice = read_stt_choice(data_dir);
    resolve_local_stt_model(choice.model.as_deref())
}

fn voice_provider(config: &Config, data_dir: &Path) -> String {
    let raw = read_object(&file(data_dir, "voice.json"));
    let value = raw
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or(&config.voice.provider);
    if value == "supertonic" {
        "phonon".to_owned()
    } else {
        value.to_owned()
    }
}

fn config_voice_providers(config: &Config) -> Vec<(String, Value)> {
    config
        .voice
        .providers
        .iter()
        .map(|(name, provider)| {
            let format = match provider.format {
                crate::config::VoiceFormat::Wav => "wav",
                crate::config::VoiceFormat::Mp3 => "mp3",
            };
            (
                name.clone(),
                json!({
                    "command": provider.command,
                    "args": provider.args,
                    "format": format,
                }),
            )
        })
        .collect()
}

fn voice_json_providers(raw: &Map<String, Value>) -> Vec<(String, Value)> {
    let Some(providers) = raw.get("providers").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (name, value) in providers {
        let Some(entry) = value.as_object() else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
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
        let args: Vec<Value> = entry
            .get("args")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|item| Value::String(item.to_owned()))
                    .collect()
            })
            .unwrap_or_default();
        let format = if entry.get("format").and_then(Value::as_str) == Some("mp3") {
            "mp3"
        } else {
            "wav"
        };
        out.push((
            name.to_owned(),
            json!({ "command": command, "args": args, "format": format }),
        ));
    }
    out
}

fn current_voice(config: &Config, raw: &Map<String, Value>) -> CurrentVoice {
    let provider = raw
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&config.voice.provider)
        .to_owned();
    let mut names: Vec<String> = config.voice.providers.keys().cloned().collect();
    for (name, _) in voice_json_providers(raw) {
        if !names.contains(&name) {
            names.push(name);
        }
    }
    CurrentVoice {
        provider,
        provider_names: names,
    }
}

fn snapshot(state: &GatewayState, data_dir: &Path) -> Value {
    let config = config_for(state);
    let voice_raw = read_object(&file(data_dir, "voice.json"));
    let stt_raw = read_object(&file(data_dir, "stt.json"));
    let tuning_raw = read_object(&file(data_dir, "tuning.json"));
    let search_raw = read_object(&file(data_dir, "search.json"));

    let provider = voice_raw
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&config.voice.provider)
        .to_owned();
    let voice = voice_raw
        .get("voice")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or(config.voice.voice.trim())
        .to_owned();
    let language = voice_raw
        .get("language")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&config.voice.language)
        .to_owned();
    let speed = voice_raw
        .get("speed")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(config.voice.speed);
    let mut engines = vec!["phonon".to_owned(), "openai".to_owned()];
    let mut provided = voice_json_providers(&voice_raw);
    for (name, _) in config_voice_providers(&config) {
        if !provided.iter().any(|(existing, _)| existing == &name) {
            provided.push((name, Value::Null));
        }
    }
    for (name, _) in provided {
        if name != "phonon" && name != "openai" && !engines.contains(&name) {
            engines.push(name);
        }
    }
    let openai = voice_raw.get("openai").and_then(Value::as_object);
    let openai_text = |key: &str| -> String {
        openai
            .and_then(|map| map.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_owned()
    };
    let openai_voice = openai_text("voice");
    let openai_format = if openai_text("format") == "wav" {
        "wav"
    } else {
        "mp3"
    };
    let openai_key = openai_text("apiKey");

    let stt_provider = match stt_raw
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(provider) => {
            if ["local", "openai", "auto"].contains(&provider) {
                provider.to_owned()
            } else {
                "local".to_owned()
            }
        }
        None => {
            let env = std::env::var("KOU_STT_PROVIDER")
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            if ["local", "openai", "auto"].contains(&env.as_str()) {
                env
            } else {
                "local".to_owned()
            }
        }
    };
    let stt_language = match stt_raw.get("language").and_then(Value::as_str) {
        Some(language) => language.trim().to_owned(),
        None => std::env::var("STT_LANGUAGE")
            .unwrap_or_default()
            .trim()
            .to_owned(),
    };
    let stt_model = stt_raw
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let stt_base_url = stt_raw
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let stt_has_key = stt_raw
        .get("apiKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|key| !key.is_empty());

    let (embedder, reranker) = memory_snapshot(&config, &search_raw);
    let memory_models = super::live::services_for_state(state)
        .and_then(|services| serde_json::to_value(services.memory.snapshot()).ok())
        .unwrap_or_else(|| {
            json!({
                "embedder": { "state": "idle", "progress": null, "model": DEFAULT_EMBEDDING_MODEL },
                "reranker": { "state": "idle", "progress": null, "model": DEFAULT_RERANKER_MODEL },
            })
        });
    let voice_models = super::live::services_for_state(state)
        .and_then(|services| serde_json::to_value(services.voice.snapshot()).ok())
        .unwrap_or_else(|| {
            json!({
                "stt": { "state": "idle", "progress": null, "model": DEFAULT_STT_MODEL },
                "tts": { "state": "idle", "progress": null, "model": "phonon" },
            })
        });
    let threshold = tuning_raw
        .get("compactionThreshold")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .unwrap_or(config.compaction_threshold);
    let telemetry_enabled = read_telemetry_state(data_dir).enabled;

    json!({
        "voice": {
            "provider": provider,
            "voice": voice,
            "language": language,
            "speed": speed,
            "engines": engines,
            "openai": {
                "baseUrl": openai_text("baseUrl"),
                "model": openai_text("model"),
                "voice": if openai_voice.is_empty() { "alloy".to_owned() } else { openai_voice },
                "format": openai_format,
                "hasKey": !openai_key.is_empty(),
            },
            "models": voice_models,
        },
        "stt": {
            "provider": stt_provider,
            "language": stt_language,
            "model": stt_model,
            "baseUrl": stt_base_url,
            "hasKey": stt_has_key,
        },
        "memory": {
            "embedder": embedder,
            "reranker": reranker,
            "models": memory_models,
        },
        "compactionThreshold": threshold,
        "telemetry": { "enabled": telemetry_enabled },
    })
}

pub async fn get(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(dir) = data_dir(&state) else {
        return http::json(StatusCode::OK, json!({}));
    };
    http::json(StatusCode::OK, snapshot(&state, dir))
}

fn current_memory_for_validation(state: &GatewayState, dir: &Path) -> CurrentMemory {
    let config = config_for(state);
    let raw = read_object(&file(dir, "search.json"));
    let (embedder, reranker) = memory_snapshot(&config, &raw);
    CurrentMemory {
        embedder_provider: embedder["provider"].as_str().unwrap_or("local").to_owned(),
        embedder_base_url: embedder["baseUrl"].as_str().unwrap_or("").to_owned(),
        embedder_model: embedder["model"].as_str().unwrap_or("").to_owned(),
        reranker_provider: reranker["provider"].as_str().unwrap_or("local").to_owned(),
        reranker_base_url: reranker["baseUrl"].as_str().unwrap_or("").to_owned(),
        reranker_model: reranker["model"].as_str().unwrap_or("").to_owned(),
    }
}

pub async fn set(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(dir) = data_dir(&state).map(Path::to_path_buf) else {
        return http::unavailable(None);
    };
    if body.len() > http::MAX_BODY {
        return http::error(StatusCode::PAYLOAD_TOO_LARGE, "the request is too large");
    }
    let text = match std::str::from_utf8(&body) {
        Ok(text) => text,
        Err(_) => return http::error(StatusCode::BAD_REQUEST, "Invalid JSON"),
    };
    let value: Value = if text.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str(text) {
            Ok(value) => value,
            Err(_) => return http::error(StatusCode::BAD_REQUEST, "Invalid JSON"),
        }
    };
    let config = config_for(&state);
    let voice_raw = read_object(&file(&dir, "voice.json"));
    let voice = current_voice(&config, &voice_raw);
    let memory = current_memory_for_validation(&state, &dir);
    let patch = match validate_patch(&value, &voice, &memory) {
        Ok(patch) => patch,
        Err(message) => return http::error(StatusCode::BAD_REQUEST, message),
    };
    let voice_patch = patch.voice.is_some();
    let stt_patch = patch.stt.is_some();
    let memory_patch = patch.memory.is_some();
    let previous_local_stt = local_stt_model(&dir);
    if let Err(message) = apply(&dir, patch) {
        return http::error(StatusCode::BAD_REQUEST, message);
    }
    if let Some(runner) = &state.turn_runner {
        runner.reload();
    }
    if std::env::var("NODE_TEST_CONTEXT").is_err() {
        let cwd = state.cwd.as_deref().unwrap_or(&dir);
        if (voice_patch || stt_patch || memory_patch)
            && let Some(services) = super::live::services_for_state(&state)
        {
            if memory_patch {
                crate::gateway::live::provision_memory_models(&dir, cwd, &config);
            }
            if voice_patch && voice_provider(&config, &dir) == "phonon" {
                services.voice.refresh_tts();
            }
            if stt_patch && stt_provider(&dir) == "local" {
                let next_local = local_stt_model(&dir);
                if next_local != previous_local_stt {
                    services.voice.refresh_stt(&next_local);
                }
            }
        }
    }
    http::json(StatusCode::OK, snapshot(&state, &dir))
}
