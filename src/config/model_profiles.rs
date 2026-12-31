// Named model profiles: each one pairs an inference provider and model for the primary
// target and an optional fallback target. The first profile (id `default`) always exists and
// is used by sessions that do not pick another one.
use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const DEFAULT_MODEL_PROFILE_ID: &str = "default";
pub const DEFAULT_PROFILE_NAME: &str = "Default";
pub const DEFAULT_REASONING: &str = "provider-default";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelTarget {
    pub provider: String,
    pub model: String,
    pub reasoning: String,
    pub context_window: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProfile {
    pub name: String,
    pub primary: ModelTarget,
    pub fallback: Option<ModelTarget>,
}

pub type ModelProfiles = BTreeMap<String, ModelProfile>;

pub fn normalize_reasoning(value: Option<&Value>) -> String {
    let Some(text) = value.and_then(Value::as_str) else {
        return DEFAULT_REASONING.to_owned();
    };
    match text.trim().to_lowercase().as_str() {
        "low" => "low",
        "medium" => "medium",
        "high" => "high",
        "none" | "off" => "none",
        "default" | "provider-default" => "provider-default",
        "minimal" => "minimal",
        "xhigh" => "xhigh",
        "max" => "max",
        _ => DEFAULT_REASONING,
    }
    .to_owned()
}

pub fn empty_target() -> ModelTarget {
    ModelTarget {
        provider: String::new(),
        model: String::new(),
        reasoning: DEFAULT_REASONING.to_owned(),
        context_window: None,
    }
}

pub fn normalize_target(raw: Option<&Value>) -> ModelTarget {
    let Some(Value::Object(record)) = raw else {
        return empty_target();
    };
    let provider = record
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let mut model = record
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if !provider.is_empty()
        && let Some(rest) = model.strip_prefix(&format!("{provider}/"))
        && !rest.is_empty()
    {
        model = rest.to_owned();
    }
    let context_window = record
        .get("contextWindow")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0);
    ModelTarget {
        provider,
        model,
        reasoning: normalize_reasoning(record.get("reasoning")),
        context_window,
    }
}

fn normalize_fallback(raw: Option<&Value>) -> Option<ModelTarget> {
    match raw {
        None | Some(Value::Null) => None,
        Some(Value::String(model)) => {
            let mut object = Map::new();
            object.insert("model".to_owned(), Value::String(model.clone()));
            let target = normalize_target(Some(&Value::Object(object)));
            (!target.model.is_empty()).then_some(target)
        }
        Some(value) => {
            let target = normalize_target(Some(value));
            (!(target.provider.is_empty() && target.model.is_empty())).then_some(target)
        }
    }
}

pub fn is_valid_model_profile_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    let rest: Vec<char> = chars.collect();
    rest.len() <= 63
        && rest
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
}

/// Normalized profiles keyed by stable id. The default profile is always present.
pub fn normalize_model_profiles(raw: Option<&Value>) -> ModelProfiles {
    let mut out = ModelProfiles::new();
    if let Some(Value::Object(map)) = raw {
        for (raw_id, value) in map {
            let id = raw_id.trim();
            if !is_valid_model_profile_id(id) {
                continue;
            }
            let Value::Object(record) = value else {
                continue;
            };
            // Legacy shape (name -> { model, fallback }) is tolerated so an unmigrated file still boots.
            let legacy_primary = if !record.contains_key("primary") && record.get("model").is_some()
            {
                let mut object = Map::new();
                if let Some(model) = record.get("model") {
                    object.insert("model".to_owned(), model.clone());
                }
                Some(Value::Object(object))
            } else {
                None
            };
            let primary = normalize_target(record.get("primary").or(legacy_primary.as_ref()));
            let fallback = normalize_fallback(record.get("fallback"));
            let name = record
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let name = if !name.is_empty() {
                name.to_owned()
            } else if id == DEFAULT_MODEL_PROFILE_ID {
                DEFAULT_PROFILE_NAME.to_owned()
            } else {
                id.to_owned()
            };
            out.insert(
                id.to_owned(),
                ModelProfile {
                    name,
                    primary,
                    fallback,
                },
            );
        }
    }
    out.entry(DEFAULT_MODEL_PROFILE_ID.to_owned())
        .or_insert_with(|| ModelProfile {
            name: DEFAULT_PROFILE_NAME.to_owned(),
            primary: empty_target(),
            fallback: None,
        });
    out
}

/// Canonical model reference handed to the provider layer: `provider/model`.
pub fn model_ref_for(target: &ModelTarget) -> String {
    let provider = target.provider.trim();
    let model = target.model.trim();
    if model.is_empty() {
        return String::new();
    }
    if provider.is_empty() {
        return model.to_owned();
    }
    if model.starts_with(&format!("{provider}/")) {
        model.to_owned()
    } else {
        format!("{provider}/{model}")
    }
}

/// Reads the profiles currently saved in `kou.config.json`, falling back to the startup table.
pub fn current_model_profiles(cwd: &Path, fallback: &ModelProfiles) -> ModelProfiles {
    let path = crate::config::config_file_path(cwd);
    if !path.is_file() {
        return fallback.clone();
    }
    match crate::config::read_config_file(&path) {
        Ok(raw) => crate::config::parse_tolerant(&raw).model_profiles,
        Err(_) => fallback.clone(),
    }
}

/// Resolves an id or display name to a profile id.
pub fn find_model_profile_id(profiles: &ModelProfiles, input: &str) -> Option<String> {
    let wanted = input.trim();
    if wanted.is_empty() {
        return None;
    }
    if profiles.contains_key(wanted) {
        return Some(wanted.to_owned());
    }
    let lower = wanted.to_lowercase();
    profiles
        .iter()
        .find(|(id, profile)| id.to_lowercase() == lower || profile.name.to_lowercase() == lower)
        .map(|(id, _)| id.clone())
}

pub fn model_profiles_to_config(profiles: &ModelProfiles) -> Value {
    let mut out = Map::new();
    for (id, profile) in profiles {
        out.insert(
            id.clone(),
            serde_json::to_value(profile).unwrap_or(Value::Null),
        );
    }
    Value::Object(out)
}

pub fn model_profiles_from_config(raw: Option<&Value>) -> ModelProfiles {
    let mut out = ModelProfiles::new();
    if let Some(Value::Object(map)) = raw {
        for (id, value) in map {
            if let Ok(profile) = serde_json::from_value::<ModelProfile>(value.clone()) {
                out.insert(id.clone(), profile);
            }
        }
    }
    out
}
