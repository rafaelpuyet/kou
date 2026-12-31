//! Persisted provider entries: `providers.json` holds addresses, dialects and env variable names,
//! never a secret.

use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::atomic::write_atomic;

use super::catalog::provider_for;
use super::read::text;
use super::types::{
    PersistOutcome, PersistedSource, ProviderEntry, ProviderSourceRef, RemoveOutcome,
};

pub(super) fn resolve(cwd: &Path, name: &str) -> PathBuf {
    let joined = cwd.join(name);
    if joined.is_absolute() {
        return joined;
    }
    std::env::current_dir()
        .map(|base| base.join(&joined))
        .unwrap_or(joined)
}

fn parse_object(text: &str) -> Option<Map<String, Value>> {
    match serde_json::from_str::<Value>(text).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

fn read_text(path: &Path) -> Result<Option<String>, io::Error> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// The stored object; empty when the file is missing, `None` when it exists but cannot be read.
pub(super) fn read_json_object(path: &Path) -> Option<Map<String, Value>> {
    match read_text(path) {
        Ok(Some(text)) => parse_object(&text),
        Ok(None) => Some(Map::new()),
        Err(_) => None,
    }
}

/// The object a write starts from. An invalid file is copied to `.invalid.bak` before replacing it.
pub(super) fn read_json_object_to_update(path: &Path) -> Result<Map<String, Value>, io::Error> {
    let Some(text) = read_text(path)? else {
        return Ok(Map::new());
    };
    match parse_object(&text) {
        Some(map) => Ok(map),
        None => {
            let mut backup = OsString::from(path.as_os_str());
            backup.push(".invalid.bak");
            fs::copy(path, PathBuf::from(backup))?;
            Ok(Map::new())
        }
    }
}

pub(super) fn write_json_atomic(
    path: &Path,
    map: &Map<String, Value>,
    private: bool,
) -> Result<(), io::Error> {
    let mut text =
        serde_json::to_string_pretty(&Value::Object(map.clone())).map_err(io::Error::other)?;
    text.push('\n');
    write_atomic(path, &text)?;
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = private;
    Ok(())
}

fn provider_fields(entry: &ProviderEntry) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("baseURL".to_owned(), Value::String(entry.base_url.clone()));
    map.insert("api".to_owned(), Value::String(entry.api.clone()));
    map.insert(
        "apiKeyEnv".to_owned(),
        Value::String(entry.api_key_env.clone()),
    );
    if let Some(headers) = &entry.headers {
        map.insert(
            "headers".to_owned(),
            serde_json::to_value(headers).unwrap_or(Value::Null),
        );
    }
    if let Some(models) = &entry.models {
        map.insert(
            "models".to_owned(),
            serde_json::to_value(models).unwrap_or(Value::Null),
        );
    }
    if let Some(query) = &entry.models_query {
        map.insert("modelsQuery".to_owned(), Value::String(query.clone()));
    }
    map
}

/// Stores the provider entry in the installation as data: that is what makes the next startup
/// resolve the provider without shipping its own entries. The key never enters here.
pub fn persist_provider_entry(
    provider: &str,
    cwd: &Path,
    models: &[String],
    source: Option<&ProviderSourceRef>,
) -> PersistOutcome {
    let path = resolve(cwd, "providers.json");
    let Some(entry) = provider_for(provider) else {
        return PersistOutcome { wrote: false, path };
    };
    let mut next = provider_fields(&entry);
    if !models.is_empty() {
        next.insert(
            "models".to_owned(),
            Value::Array(models.iter().cloned().map(Value::String).collect()),
        );
    }
    if let Some(source) = source {
        let mut reference = Map::new();
        reference.insert(
            "connector".to_owned(),
            Value::String(source.connector.clone()),
        );
        reference.insert("source".to_owned(), Value::String(source.source.clone()));
        next.insert("source".to_owned(), Value::Object(reference));
    }
    let Ok(mut data) = read_json_object_to_update(&path) else {
        return PersistOutcome { wrote: false, path };
    };
    data.insert(provider.to_owned(), Value::Object(next));
    let wrote = write_json_atomic(&path, &data, false).is_ok();
    PersistOutcome { wrote, path }
}

/// Removes only this product's entry from `providers.json`: other entries stay untouched.
pub fn remove_provider_entry(provider: &str, cwd: &Path) -> RemoveOutcome {
    let path = resolve(cwd, "providers.json");
    let mut data = read_json_object(&path).unwrap_or_default();
    if !data.contains_key(provider) {
        return RemoveOutcome {
            removed: false,
            path,
        };
    }
    data.remove(provider);
    let removed = write_json_atomic(&path, &data, false).is_ok();
    RemoveOutcome { removed, path }
}

/// Synchronized sources stored with the installation's provider entries, to register at boot.
pub fn persisted_provider_sources(cwd: &Path) -> Vec<PersistedSource> {
    let data = read_json_object(&resolve(cwd, "providers.json")).unwrap_or_default();
    let mut out = Vec::new();
    for (provider, value) in data {
        if provider == "$comment" {
            continue;
        }
        let Value::Object(record) = value else {
            continue;
        };
        let Some(Value::Object(source)) = record.get("source") else {
            continue;
        };
        let connector = text(source.get("connector"));
        let id = text(source.get("source"));
        if connector.is_empty() || id.is_empty() {
            continue;
        }
        out.push(PersistedSource {
            provider,
            connector,
            source: id,
        });
    }
    out
}
