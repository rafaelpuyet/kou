//! Model ids added by hand to a provider that does not publish them (`custom-models.json`).
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

fn path_of(data_dir: &Path) -> PathBuf {
    data_dir.join("custom-models.json")
}

fn read_object(path: &Path) -> Map<String, Value> {
    let Ok(text) = fs::read_to_string(path) else {
        return Map::new();
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

fn read_to_update(path: &Path) -> Map<String, Value> {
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

fn ids_of(stored: &Map<String, Value>, provider: &str) -> Vec<String> {
    stored
        .get(provider)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|id| !id.trim().is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

pub fn custom_models(data_dir: &Path, provider: &str) -> Vec<String> {
    ids_of(&read_object(&path_of(data_dir)), provider)
}

fn update(data_dir: &Path, provider: &str, change: impl FnOnce(Vec<String>) -> Vec<String>) {
    let path = path_of(data_dir);
    let mut stored = read_to_update(&path);
    let before = ids_of(&stored, provider);
    let ids = change(before.clone());
    if ids.len() == before.len() {
        return;
    }
    stored.remove(provider);
    if !ids.is_empty() {
        stored.insert(
            provider.to_owned(),
            Value::Array(ids.into_iter().map(Value::String).collect()),
        );
    }
    if let Ok(text) = serde_json::to_string_pretty(&Value::Object(stored)) {
        let _ = crate::atomic::write_atomic(&path, &format!("{text}\n"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
    }
}

fn bare(provider: &str, model: &str) -> String {
    let prefix = format!("{provider}/");
    model.strip_prefix(&prefix).unwrap_or(model).to_owned()
}

pub fn add_custom_model(data_dir: &Path, provider: &str, model: &str) {
    let id = bare(provider, model.trim());
    update(data_dir, provider, |mut ids| {
        if !ids.contains(&id) {
            ids.push(id);
        }
        ids
    });
}

pub fn remove_custom_model(data_dir: &Path, provider: &str, model: &str) {
    let id = bare(provider, model.trim());
    update(data_dir, provider, |ids| {
        ids.into_iter().filter(|item| item != &id).collect()
    });
}

pub fn forget_custom_models(data_dir: &Path, provider: &str) {
    update(data_dir, provider, |_| Vec::new());
}

/// All custom model ids grouped by provider, for catalog composition.
pub fn all_custom_models(data_dir: &Path) -> BTreeMap<String, Vec<String>> {
    read_object(&path_of(data_dir))
        .into_iter()
        .map(|(provider, _)| {
            let ids = custom_models(data_dir, &provider);
            (provider, ids)
        })
        .filter(|(_, ids)| !ids.is_empty())
        .collect()
}
