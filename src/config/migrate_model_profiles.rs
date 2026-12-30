// One-time migration from the old global model/provider configuration and its runtime choice
// files into the named model profiles. Runs before schema parsing and rewrites kou.config.json
// atomically after keeping a `.bak` copy; a config already in the new shape is left alone.
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde_json::{Map, Value};

use super::model_profiles::{
    DEFAULT_MODEL_PROFILE_ID, DEFAULT_PROFILE_NAME, DEFAULT_REASONING, ModelProfile, ModelProfiles,
    ModelTarget, model_profiles_to_config, normalize_model_profiles, normalize_reasoning,
};
use super::{log_warn, persist};
use crate::llm::catalog::{ProviderCatalog, load_providers_catalog, split_model_id};
use crate::util::logger;

fn text(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned()
}

fn read_json_object(path: &Path) -> Map<String, Value> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Map::new();
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

fn is_old_profile_entry(value: &Value) -> bool {
    let Value::Object(record) = value else {
        return false;
    };
    matches!(record.get("model"), Some(Value::String(_))) && !record.contains_key("primary")
}

/// True when the raw config still carries the old global model/provider keys or old profiles.
pub fn needs_model_profile_migration(raw: &Map<String, Value>) -> bool {
    for key in ["model", "provider", "profile", "profiles"] {
        if raw.contains_key(key) {
            return true;
        }
    }
    if let Some(Value::Object(profiles)) = raw.get("modelProfiles") {
        return profiles.values().any(is_old_profile_entry);
    }
    false
}

fn target_from(
    model_string: &str,
    provider_default: &str,
    reasoning: &str,
    context_window: Option<u64>,
    catalog: &ProviderCatalog,
) -> ModelTarget {
    let model = model_string.trim();
    if model.is_empty() {
        return ModelTarget {
            provider: String::new(),
            model: String::new(),
            reasoning: reasoning.to_owned(),
            context_window,
        };
    }
    let (prefix, id) = split_model_id(model);
    if let Some(prefix) = prefix
        && !id.is_empty()
        && catalog.contains_key(&prefix)
    {
        return ModelTarget {
            provider: prefix,
            model: id,
            reasoning: reasoning.to_owned(),
            context_window,
        };
    }
    let provider = provider_default.trim();
    let mut model_id = model.to_owned();
    let prefix = format!("{provider}/");
    if !provider.is_empty() && model_id.starts_with(&prefix) && model_id.len() > provider.len() + 1
    {
        model_id = model_id[provider.len() + 1..].to_owned();
    }
    ModelTarget {
        provider: provider.to_owned(),
        model: model_id,
        reasoning: reasoning.to_owned(),
        context_window,
    }
}

fn positive_int(value: Option<&Value>) -> Option<u64> {
    let value = value?;
    if let Some(number) = value.as_u64() {
        return (number > 0).then_some(number);
    }
    value
        .as_f64()
        .filter(|number| number.is_finite() && *number > 0.0 && number.fract() == 0.0)
        .and_then(|number| u64::try_from(number as i128).ok())
}

fn normalize_single_profile(id: &str, value: &Value) -> Option<ModelProfile> {
    let mut map = Map::new();
    map.insert(id.to_owned(), value.clone());
    normalize_model_profiles(Some(&Value::Object(map)))
        .remove(id)
        .map(|profile| ModelProfile {
            name: profile.name,
            primary: profile.primary,
            fallback: profile.fallback,
        })
}

fn env_text(env: &dyn Fn(&str) -> Option<String>, name: &str) -> String {
    env(name)
        .map(|value| value.trim().to_owned())
        .unwrap_or_default()
}

#[derive(Debug, Default)]
struct OldProfile {
    model: String,
    fallback: String,
}

/// Migrates legacy model/provider settings and returns the updated config map; a failed
/// persist leaves the original file intact and keeps the migrated shape in memory.
pub fn migrate_legacy_model_config_with(
    cwd: &Path,
    raw: Map<String, Value>,
    config_path: &Path,
    env: &dyn Fn(&str) -> Option<String>,
) -> Map<String, Value> {
    let raw_data_dir = {
        let configured = text(raw.get("dataDir"));
        if configured.is_empty() {
            "./data".to_owned()
        } else {
            configured
        }
    };
    let data_dir = cwd.join(raw_data_dir);
    let model_file = read_json_object(&data_dir.join("model.json"));
    let provider_file = read_json_object(&data_dir.join("provider.json"));
    let fallback_file = read_json_object(&data_dir.join("fallback.json"));
    let tuning_file = read_json_object(&data_dir.join("tuning.json"));

    let raw_provider = match raw.get("provider") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let env_provider = env_text(env, "PROVIDER");
    let env_base_url = env_text(env, "BASE_URL");
    let env_api_key = env_text(env, "API_KEY");
    let env_bare_key_provider =
        if env_provider.is_empty() && env_base_url.is_empty() && !env_api_key.is_empty() {
            "openai".to_owned()
        } else {
            String::new()
        };
    let provider_from_file = text(provider_file.get("name"));
    let legacy_provider_name = if !provider_from_file.is_empty() {
        provider_from_file
    } else if provider_file.get("cleared") == Some(&Value::Bool(true)) {
        String::new()
    } else if !env_provider.is_empty() {
        env_provider
    } else if !env_bare_key_provider.is_empty() {
        env_bare_key_provider
    } else {
        text(raw_provider.get("name"))
    };
    let legacy_model = {
        let from_file = text(model_file.get("model"));
        if !from_file.is_empty() {
            from_file
        } else {
            let from_env = env_text(env, "MODEL");
            if !from_env.is_empty() {
                from_env
            } else {
                text(raw.get("model"))
            }
        }
    };
    let model_reasoning = model_file
        .get("reasoning")
        .cloned()
        .unwrap_or(Value::String(DEFAULT_REASONING.to_owned()));
    let legacy_reasoning = normalize_reasoning(Some(&model_reasoning));
    let saved_fallback = fallback_file
        .get("model")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_owned());
    let legacy_fallback = match saved_fallback {
        Some(value) => value,
        None => env_text(env, "FALLBACK_MODEL"),
    };
    let fallback_file_reasoning = fallback_file
        .get("reasoning")
        .cloned()
        .unwrap_or(Value::String(DEFAULT_REASONING.to_owned()));
    let fallback_reasoning = normalize_reasoning(Some(&fallback_file_reasoning));
    let primary_window = positive_int(tuning_file.get("contextWindow"));
    let fallback_window = positive_int(fallback_file.get("contextWindow"));

    let old_raw = match raw.get("modelProfiles") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let mut old_profiles: BTreeMap<String, OldProfile> = BTreeMap::new();
    let mut new_profiles: BTreeMap<String, ModelProfile> = BTreeMap::new();
    for (key, value) in &old_raw {
        if is_old_profile_entry(value) {
            let Value::Object(entry) = value else {
                continue;
            };
            old_profiles.insert(
                key.clone(),
                OldProfile {
                    model: text(entry.get("model")),
                    fallback: text(entry.get("fallback")),
                },
            );
        } else if key.trim() != DEFAULT_MODEL_PROFILE_ID
            && let Some(profile) = normalize_single_profile(key.trim(), value)
        {
            new_profiles.insert(key.trim().to_owned(), profile);
        }
    }
    let existing_new_default = old_raw
        .get(DEFAULT_MODEL_PROFILE_ID)
        .filter(|value| !is_old_profile_entry(value))
        .and_then(|value| normalize_single_profile(DEFAULT_MODEL_PROFILE_ID, value));

    let catalog = load_providers_catalog(cwd);
    let old_default = old_profiles.get(DEFAULT_MODEL_PROFILE_ID);
    let default_primary_model = if !legacy_model.is_empty() {
        legacy_model
    } else {
        old_default
            .map(|entry| entry.model.clone())
            .unwrap_or_default()
    };
    let default_fallback_model = if !legacy_fallback.is_empty() {
        legacy_fallback.clone()
    } else {
        old_default
            .map(|entry| entry.fallback.clone())
            .unwrap_or_default()
    };

    let mut profiles: ModelProfiles = BTreeMap::new();
    match (default_primary_model.is_empty(), existing_new_default) {
        (true, Some(existing)) => {
            profiles.insert(DEFAULT_MODEL_PROFILE_ID.to_owned(), existing);
        }
        _ => {
            let primary = target_from(
                &default_primary_model,
                &legacy_provider_name,
                &legacy_reasoning,
                primary_window,
                &catalog,
            );
            let fallback = Some(target_from(
                &default_fallback_model,
                &legacy_provider_name,
                &fallback_reasoning,
                fallback_window,
                &catalog,
            ))
            .filter(|fallback| {
                !(fallback.model.is_empty()
                    || (fallback.model == primary.model && fallback.provider == primary.provider))
            });
            profiles.insert(
                DEFAULT_MODEL_PROFILE_ID.to_owned(),
                ModelProfile {
                    name: DEFAULT_PROFILE_NAME.to_owned(),
                    primary,
                    fallback,
                },
            );
        }
    }

    for (name, entry) in &old_profiles {
        let key = name.trim();
        if key == DEFAULT_MODEL_PROFILE_ID
            || !super::model_profiles::is_valid_model_profile_id(key)
            || entry.model.is_empty()
        {
            continue;
        }
        let primary = target_from(
            &entry.model,
            &legacy_provider_name,
            DEFAULT_REASONING,
            None,
            &catalog,
        );
        let fallback_model = if entry.fallback.is_empty() {
            legacy_fallback.as_str()
        } else {
            entry.fallback.as_str()
        };
        let fallback = Some(target_from(
            fallback_model,
            &legacy_provider_name,
            &fallback_reasoning,
            None,
            &catalog,
        ))
        .filter(|fallback| {
            !(fallback.model.is_empty()
                || (fallback.model == primary.model && fallback.provider == primary.provider))
        });
        profiles.insert(
            key.to_owned(),
            ModelProfile {
                name: key.to_owned(),
                primary,
                fallback,
            },
        );
    }
    for (id, profile) in new_profiles {
        profiles.entry(id).or_insert(profile);
    }

    let serialized = serde_json::to_value(&profiles).unwrap_or(Value::Null);
    let normalized = normalize_model_profiles(Some(&serialized));

    let mut next = raw;
    for key in ["model", "provider", "profile", "profiles"] {
        next.remove(key);
    }
    next.insert(
        "modelProfiles".to_owned(),
        model_profiles_to_config(&normalized),
    );
    match persist::backup_and_write(config_path, &next) {
        Ok(()) => logger::info(format!(
            "[config] migrated model configuration to named profiles in {}",
            config_path.display()
        )),
        Err(error) => log_warn(&format!(
            "[config] could not persist model profile migration ({error}); using it in memory"
        )),
    }
    next
}

/// Migrates legacy model settings using the process environment.
pub fn migrate_legacy_model_config(
    cwd: &Path,
    raw: Map<String, Value>,
    config_path: &Path,
) -> Map<String, Value> {
    migrate_legacy_model_config_with(cwd, raw, config_path, &|name| std::env::var(name).ok())
}
