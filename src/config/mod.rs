// Global configuration: `kou.config.json` parsed tolerantly. Legacy files migrate before
// parsing; an invalid value falls back to its default behind a warning and boot never aborts;
// environment overrides apply on top.
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

pub mod clock;
pub mod migrate_model_profiles;
pub mod migrate_view_permissions;
pub mod model_profiles;
mod parse;
mod persist;
mod types;

pub use parse::parse_tolerant;
pub use types::{
    Config, EmbeddingProvider, Embeddings, ExecPermissions, MemoryLimits, ModelDecisionTarget,
    Permissions, Reranker, RerankerProvider, Subagents, Voice, VoiceFormat, VoiceProvider,
};

pub const CONFIG_FILE: &str = "kou.config.json";

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("{0} is not valid JSON ({1})")]
    InvalidJson(String, String),
    #[error("{0} is not a valid configuration object")]
    NotAnObject(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

pub fn config_file_path(cwd: &Path) -> PathBuf {
    cwd.join(CONFIG_FILE)
}

pub(crate) fn log_warn(message: &str) {
    crate::util::logger::warn(message);
}

fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// Reads `kou.config.json`. A missing file is an empty config; a directory at that path is a
/// bind-mount of a missing host file and is ignored with the remedy.
pub fn read_config_file(path: &Path) -> Result<Map<String, Value>, ConfigError> {
    read_config_file_with_env(path, &process_env)
}

/// Reads and migrates `kou.config.json` using an explicit environment lookup.
pub fn read_config_file_with_env(
    path: &Path,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Map<String, Value>, ConfigError> {
    let cwd = path.parent().unwrap_or_else(|| Path::new("."));
    read_config_file_in_with_env(path, cwd, env)
}

fn read_config_file_in_with_env(
    path: &Path,
    cwd: &Path,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Map<String, Value>, ConfigError> {
    let Ok(metadata) = fs::metadata(path) else {
        return Ok(Map::new());
    };
    if !metadata.is_file() {
        log_warn(&format!(
            "[config] {} is a directory, not a file: a bind-mount of a missing host {CONFIG_FILE} \
             leaves one behind. Ignoring it (cp kou.config.example.json {CONFIG_FILE}).",
            path.display()
        ));
        return Ok(Map::new());
    }
    let raw = fs::read_to_string(path)?;
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|error| ConfigError::InvalidJson(path.display().to_string(), error.to_string()))?;
    let mut map = match parsed {
        Value::Object(map) => map,
        _ => return Err(ConfigError::NotAnObject(path.display().to_string())),
    };
    if migrate_model_profiles::needs_model_profile_migration(&map) {
        map = migrate_model_profiles::migrate_legacy_model_config_with(cwd, map, path, env);
    }
    if migrate_view_permissions::needs_view_permission_migration(&map) {
        map = migrate_view_permissions::migrate_legacy_view_permissions(map, path);
    }
    Ok(map)
}

fn env_text(name: &str) -> String {
    std::env::var(name)
        .map(|value| value.trim().to_owned())
        .unwrap_or_default()
}

/// Values are merged by path: a JSON object merges key by key, anything else replaces.
fn deep_merge(base: &mut Map<String, Value>, overlay: &Map<String, Value>) {
    for (key, value) in overlay {
        match (base.get_mut(key), value) {
            (Some(Value::Object(base_child)), Value::Object(overlay_child)) => {
                deep_merge(base_child, overlay_child);
            }
            _ => {
                base.insert(key.clone(), value.clone());
            }
        }
    }
}

/// The single timezone source: env `KOU_TZ` > config `timezone` > env `TZ` > "" (system default).
pub fn resolve_timezone(config_timezone: &str) -> String {
    let kou = env_text("KOU_TZ");
    if !kou.is_empty() {
        return kou;
    }
    let configured = config_timezone.trim();
    if !configured.is_empty() {
        return configured.to_owned();
    }
    env_text("TZ")
}

fn non_empty_env(env: &dyn Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    let value = env(name)?;
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn apply_env_with(env: &dyn Fn(&str) -> Option<String>) -> Map<String, Value> {
    let mut raw = Map::new();
    if let Some(data_dir) = non_empty_env(env, "DATA_DIR") {
        raw.insert("dataDir".to_owned(), Value::String(data_dir));
    }
    if let Some(memory_dir) = non_empty_env(env, "MEMORY_DIR") {
        raw.insert("memoryDir".to_owned(), Value::String(memory_dir));
    }
    for (section, prefix) in [("embeddings", "EMBEDDINGS"), ("reranker", "RERANKER")] {
        let base_url = non_empty_env(env, &format!("{prefix}_BASE_URL"));
        let model = non_empty_env(env, &format!("{prefix}_MODEL"));
        let api_key = non_empty_env(env, &format!("{prefix}_API_KEY"));
        if base_url.is_none() && model.is_none() && api_key.is_none() {
            continue;
        }
        let entry = raw
            .entry(section.to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Value::Object(entry) = entry {
            if let Some(value) = base_url {
                entry.insert("baseUrl".to_owned(), Value::String(value));
            }
            if let Some(value) = model {
                entry.insert("model".to_owned(), Value::String(value));
            }
            if let Some(value) = api_key {
                entry.insert("apiKey".to_owned(), Value::String(value));
            }
        }
    }
    raw
}

pub fn load_config(cwd: &Path) -> Result<Config, ConfigError> {
    load_config_with_env(cwd, process_env)
}

/// Loads the configuration with an explicit environment lookup.
pub fn load_config_with_env(
    cwd: &Path,
    env: impl Fn(&str) -> Option<String>,
) -> Result<Config, ConfigError> {
    let path = config_file_path(cwd);
    let file = read_config_file_in_with_env(&path, cwd, &env)?;
    let mut merged = Map::new();
    for (key, value) in &file {
        merged.insert(key.clone(), value.clone());
    }
    let overlay = apply_env_with(&env);
    deep_merge(&mut merged, &overlay);
    Ok(parse_tolerant(&merged))
}

/// Absolute path of the state directory and the local MCP scripts folder inside it.
pub fn ensure_data_dirs(config: &Config, cwd: &Path) -> std::io::Result<PathBuf> {
    let dir = crate::memory::path_util::resolve_from(cwd, Path::new(&config.data_dir));
    fs::create_dir_all(&dir)?;
    fs::create_dir_all(dir.join("tools"))?;
    Ok(dir)
}
