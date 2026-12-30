//! Live configuration routes: settings snapshot placeholder plus model profiles and the global
//! decision model, persisted atomically into `kou.config.json`.
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::DecisionModel;
use rand::Rng;
use serde_json::{Map, Value};

use super::http;
use super::router::{GatewayState, is_authorized};
use crate::atomic::write_atomic;
use crate::config::model_profiles::{
    DEFAULT_MODEL_PROFILE_ID, ModelProfile, ModelProfiles, is_valid_model_profile_id,
    model_profiles_to_config, model_ref_for, normalize_target,
};
use crate::config::{CONFIG_FILE, parse_tolerant, read_config_file};
use crate::routine::load_routine_jobs;

/// The settings snapshot the desktop client reads; without a settings service it is empty.
pub async fn settings(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    http::json(StatusCode::OK, serde_json::json!({}))
}

fn config_path(state: &GatewayState) -> Option<PathBuf> {
    state.cwd.as_ref().map(|cwd| cwd.join(CONFIG_FILE))
}

fn parse_json_value(body: &[u8], empty_is_object: bool) -> Result<Value, Response> {
    let text = std::str::from_utf8(body).map_err(|_| http::invalid_json())?;
    if text.trim().is_empty() {
        if empty_is_object {
            return Ok(serde_json::json!({}));
        }
        return Err(http::invalid_json());
    }
    serde_json::from_str(text).map_err(|_| http::invalid_json())
}

fn read_config_map(path: &Path) -> Result<Map<String, Value>, String> {
    if !path.is_file() {
        return Ok(Map::new());
    }
    let raw = fs::read_to_string(path).map_err(|error| error.to_string())?;
    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|error| format!("{} is not valid JSON ({error})", path.display()))?;
    match parsed {
        Value::Object(map) => Ok(map),
        _ => Err(format!(
            "{} is not a valid configuration object",
            path.display()
        )),
    }
}

fn write_config_map(path: &Path, map: &Map<String, Value>) -> Result<(), String> {
    let mut text = serde_json::to_string_pretty(&Value::Object(map.clone()))
        .map_err(|error| error.to_string())?;
    text.push('\n');
    write_atomic(path, &text).map_err(|error| error.to_string())
}

fn current_profiles(state: &GatewayState) -> Option<ModelProfiles> {
    let cwd = state.cwd.as_ref()?;
    let raw = read_config_file(&cwd.join(CONFIG_FILE)).unwrap_or_default();
    Some(parse_tolerant(&raw).model_profiles)
}

fn profile_snapshot(profiles: &ModelProfiles) -> Value {
    let mut entries: Vec<(&String, &ModelProfile)> = profiles.iter().collect();
    entries.sort_by(|(left_id, left), (right_id, right)| {
        let left_default = left_id.as_str() == DEFAULT_MODEL_PROFILE_ID;
        let right_default = right_id.as_str() == DEFAULT_MODEL_PROFILE_ID;
        right_default
            .cmp(&left_default)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.name.cmp(&right.name))
    });
    let list: Vec<Value> = entries
        .into_iter()
        .map(|(id, profile)| {
            let mut object = Map::new();
            object.insert("id".to_owned(), Value::String(id.clone()));
            if let Value::Object(fields) = serde_json::to_value(profile).unwrap_or(Value::Null) {
                object.extend(fields);
            }
            Value::Object(object)
        })
        .collect();
    serde_json::json!({ "profiles": list })
}

fn new_profile_id(used: &ModelProfiles, current: &ModelProfiles) -> String {
    loop {
        let mut bytes = [0u8; 4];
        rand::rng().fill(&mut bytes);
        let suffix: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let id = format!("p_{suffix}");
        if !used.contains_key(&id) && !current.contains_key(&id) {
            return id;
        }
    }
}

fn parse_profiles_patch(
    body: &Value,
    current: &ModelProfiles,
    in_use: impl Fn(&str) -> bool,
) -> Result<ModelProfiles, String> {
    let Value::Object(body) = body else {
        return Err("Expected a JSON object".to_owned());
    };
    let Some(Value::Array(list)) = body.get("profiles") else {
        return Err("profiles must be an array".to_owned());
    };
    let mut next = ModelProfiles::new();
    let mut names = BTreeSet::new();
    for (index, raw) in list.iter().enumerate() {
        let Value::Object(record) = raw else {
            return Err(format!(
                "profile at position {} must be an object",
                index + 1
            ));
        };
        let raw_name = record
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if raw_name.is_empty() {
            return Err(format!("profile at position {} needs a name", index + 1));
        }
        if raw_name.chars().count() > 64 {
            return Err(format!("profile name \"{raw_name}\" exceeds 64 characters"));
        }
        let name_key = raw_name.to_lowercase();
        if !names.insert(name_key) {
            return Err(format!("duplicate model profile name \"{raw_name}\""));
        }
        let raw_id = record
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let id = if raw_id.is_empty() {
            new_profile_id(&next, current)
        } else {
            if !is_valid_model_profile_id(raw_id) {
                return Err(format!(
                    "profile id \"{raw_id}\" is invalid: use 1-64 letters, digits, \"_\" or \"-\" and start with a letter or digit"
                ));
            }
            raw_id.to_owned()
        };
        if next.contains_key(&id) {
            return Err(format!("duplicate model profile id \"{id}\""));
        }
        let Some(primary_raw) = record.get("primary").filter(|value| value.is_object()) else {
            return Err(format!(
                "profile \"{raw_name}\" needs a primary provider and model"
            ));
        };
        let primary = normalize_target(Some(primary_raw));
        if primary.provider.is_empty() {
            return Err(format!("profile \"{raw_name}\" needs a primary provider"));
        }
        if primary.model.is_empty() {
            return Err(format!("profile \"{raw_name}\" needs a primary model"));
        }
        let fallback = match record.get("fallback") {
            None | Some(Value::Null) => None,
            Some(Value::Object(fields)) => {
                let has_model = fields
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .is_some_and(|value| !value.is_empty());
                let has_provider = fields
                    .get("provider")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .is_some_and(|value| !value.is_empty());
                if has_model || has_provider {
                    let target = normalize_target(Some(&Value::Object(fields.clone())));
                    if target.provider.is_empty() {
                        return Err(format!(
                            "fallback for profile \"{raw_name}\" needs a provider"
                        ));
                    }
                    if target.model.is_empty() {
                        return Err(format!("fallback for profile \"{raw_name}\" needs a model"));
                    }
                    (model_ref_for(&target) != model_ref_for(&primary)).then_some(target)
                } else {
                    None
                }
            }
            Some(_) => {
                return Err(format!(
                    "fallback for profile \"{raw_name}\" must be an object or null"
                ));
            }
        };
        next.insert(
            id,
            ModelProfile {
                name: raw_name.to_owned(),
                primary,
                fallback,
            },
        );
    }
    if !next.contains_key(DEFAULT_MODEL_PROFILE_ID) {
        return Err("the default model profile cannot be removed".to_owned());
    }
    for (id, profile) in current {
        if !next.contains_key(id) && in_use(id) {
            return Err(format!(
                "model profile \"{}\" is in use by a session or routine",
                profile.name
            ));
        }
    }
    Ok(next)
}

fn profile_in_use(state: &GatewayState, id: &str) -> bool {
    if let Some(store) = &state.sessions
        && let Ok(sessions) = store.list_sessions()
        && sessions
            .iter()
            .any(|session| session.model_profile.as_deref() == Some(id))
    {
        return true;
    }
    if let Some(data_dir) = &state.data_dir
        && let Ok(jobs) = load_routine_jobs(data_dir)
        && jobs.iter().any(|job| job.profile.as_deref() == Some(id))
    {
        return true;
    }
    false
}

pub async fn get_model_profiles(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(profiles) = current_profiles(&state) else {
        return http::unavailable(None);
    };
    http::json(StatusCode::OK, profile_snapshot(&profiles))
}

pub async fn set_model_profiles(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(path) = config_path(&state) else {
        return http::unavailable(None);
    };
    let Some(current) = current_profiles(&state) else {
        return http::unavailable(None);
    };
    let value = match parse_json_value(&body, true) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let next = match parse_profiles_patch(&value, &current, |id| profile_in_use(&state, id)) {
        Ok(next) => next,
        Err(message) => return http::error(StatusCode::BAD_REQUEST, message),
    };
    let mut config = match read_config_map(&path) {
        Ok(map) => map,
        Err(message) => return http::error(StatusCode::BAD_REQUEST, message),
    };
    config.insert("modelProfiles".to_owned(), model_profiles_to_config(&next));
    if let Err(message) = write_config_map(&path, &config) {
        return http::error(StatusCode::BAD_REQUEST, message);
    }
    if let Some(data_dir) = state.data_dir.as_deref()
        && let Some(models) = super::models_live::models_for(data_dir)
    {
        models.set_model_profiles(next.clone());
        tokio::spawn(async move {
            models.refresh_capabilities().await;
        });
    }
    if let Some(runner) = &state.turn_runner {
        runner.reload();
    }
    http::json(StatusCode::OK, profile_snapshot(&next))
}

pub async fn get_decision_model(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(cwd) = &state.cwd else {
        return http::unavailable(None);
    };
    let raw = read_config_file(&cwd.join(CONFIG_FILE)).unwrap_or_default();
    let config = parse_tolerant(&raw);
    let provider = config.decision_model.provider.trim().to_owned();
    let model = config.decision_model.model.trim().to_owned();
    http::json(StatusCode::OK, DecisionModel { provider, model })
}

pub async fn set_decision_model(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(path) = config_path(&state) else {
        return http::unavailable(None);
    };
    let parsed: DecisionModel = match http::parse_body(&body, true) {
        Ok(model) => model,
        Err(response) => return response,
    };
    let next = DecisionModel {
        provider: parsed.provider.trim().to_owned(),
        model: parsed.model.trim().to_owned(),
    };
    if !next.is_valid() {
        return http::error(StatusCode::BAD_REQUEST, "invalid decision model");
    }
    let mut config = match read_config_map(&path) {
        Ok(map) => map,
        Err(message) => return http::error(StatusCode::BAD_REQUEST, message),
    };
    config.insert(
        "decisionModel".to_owned(),
        serde_json::json!({ "provider": next.provider, "model": next.model }),
    );
    if let Err(message) = write_config_map(&path, &config) {
        return http::error(StatusCode::BAD_REQUEST, message);
    }
    if let Some(runner) = &state.turn_runner {
        runner.reload();
    }
    http::json(StatusCode::OK, next)
}
