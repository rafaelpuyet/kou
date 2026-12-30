//! Persisted connector source references, pruning of retired connectors and origin resolution.
//! These files hold non-secret routing references only.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use super::read::text;
use super::store::{read_json_object, read_json_object_to_update, resolve, write_json_atomic};
use super::types::{
    ConnectorCredential, ConnectorError, OriginSource, PersistOutcome, PersistedSource,
    ProviderSourceRef, RemoveOutcome,
};
use super::{connector_by_id, extract_credential};

const SOURCE_STORE_FILE: &str = "connector-sources.json";
const REMOVED_CONNECTORS: [&str; 3] = ["claude", "grok", "antigravity"];

fn source_store_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SOURCE_STORE_FILE)
}

fn read_source_store(data_dir: &Path) -> BTreeMap<String, ProviderSourceRef> {
    let data = read_json_object(&source_store_path(data_dir)).unwrap_or_default();
    let mut out = BTreeMap::new();
    for (provider, value) in data {
        if provider == "$comment" || provider.trim().is_empty() {
            continue;
        }
        let Value::Object(record) = value else {
            continue;
        };
        let connector = text(record.get("connector"));
        let id = text(record.get("source"));
        if connector.is_empty() || id.is_empty() {
            continue;
        }
        out.insert(
            provider,
            ProviderSourceRef {
                connector,
                source: id,
            },
        );
    }
    out
}

/// Stores only the non-secret source reference under the persistent data directory.
pub fn persist_provider_source(
    provider: &str,
    source: &ProviderSourceRef,
    data_dir: &Path,
) -> PersistOutcome {
    let path = source_store_path(data_dir);
    let name = provider.trim();
    let connector = source.connector.trim();
    let id = source.source.trim();
    if name.is_empty() || connector.is_empty() || id.is_empty() {
        return PersistOutcome { wrote: false, path };
    }
    let current = read_source_store(data_dir);
    if let Some(existing) = current.get(name)
        && existing.connector == connector
        && existing.source == id
    {
        return PersistOutcome { wrote: true, path };
    }
    let Ok(mut next) = read_json_object_to_update(&path) else {
        return PersistOutcome { wrote: false, path };
    };
    let mut reference = Map::new();
    reference.insert("connector".to_owned(), Value::String(connector.to_owned()));
    reference.insert("source".to_owned(), Value::String(id.to_owned()));
    next.insert(name.to_owned(), Value::Object(reference));
    let wrote = write_json_atomic(&path, &next, true).is_ok();
    PersistOutcome { wrote, path }
}

/// Whether the person removed this provider, so its account does not bring it back at startup.
pub fn provider_dismissed(provider: &str, data_dir: &Path) -> bool {
    read_json_object(&source_store_path(data_dir))
        .and_then(|data| data.get(provider).cloned())
        .and_then(|value| {
            value
                .as_object()
                .and_then(|entry| entry.get("dismissed"))
                .cloned()
        })
        .map(|value| value == Value::Bool(true))
        .unwrap_or(false)
}

/// Remembers that the person removed a provider that its linked account would add again.
pub fn dismiss_provider(provider: &str, data_dir: &Path) -> Result<(), io::Error> {
    let path = source_store_path(data_dir);
    let mut next = read_json_object_to_update(&path)?;
    let mut entry = Map::new();
    entry.insert("dismissed".to_owned(), Value::Bool(true));
    next.insert(provider.to_owned(), Value::Object(entry));
    write_json_atomic(&path, &next, true)
}

/// Forgets the source reference of a removed provider in the persistent data directory.
pub fn remove_provider_source(provider: &str, data_dir: &Path) -> RemoveOutcome {
    let path = source_store_path(data_dir);
    let name = provider.trim();
    let mut current = read_json_object(&path).unwrap_or_default();
    if name.is_empty() || !current.contains_key(name) {
        return RemoveOutcome {
            removed: false,
            path,
        };
    }
    current.remove(name);
    let removed = write_json_atomic(&path, &current, true).is_ok();
    RemoveOutcome { removed, path }
}

/// Sources kept under the data directory, readable without depending on the working directory.
pub fn persisted_data_dir_sources(data_dir: &Path) -> Vec<PersistedSource> {
    read_source_store(data_dir)
        .into_iter()
        .map(|(provider, reference)| PersistedSource {
            provider,
            connector: reference.connector,
            source: reference.source,
        })
        .collect()
}

fn connector_of_ref(source: &str) -> &str {
    source.split(':').next().unwrap_or("").trim()
}

fn remove_retired_entries(
    data: Map<String, Value>,
    connector_of: impl Fn(&Value) -> String,
) -> (Map<String, Value>, bool) {
    let mut next = Map::new();
    let mut changed = false;
    for (key, value) in data {
        if REMOVED_CONNECTORS.contains(&connector_of(&value).as_str()) {
            changed = true;
            continue;
        }
        next.insert(key, value);
    }
    (next, changed)
}

fn source_connector_of(value: &Value) -> String {
    let Some(record) = value.as_object() else {
        return String::new();
    };
    let holder = match record.get("source") {
        Some(Value::Object(nested)) => nested,
        _ => record,
    };
    text(holder.get("connector"))
}

fn store_connector_of(value: &Value) -> String {
    value
        .as_object()
        .map(|record| text(record.get("connector")))
        .unwrap_or_default()
}

/// Prunes persisted entries left by connectors no longer shipped. Each rewritten file keeps a
/// `.bak` copy; on a write failure the previous contents are restored and a second run is a no-op.
pub fn prune_removed_connector_entries(cwd: &Path, data_dir: &Path) -> Vec<PathBuf> {
    type ConnectorOf = fn(&Value) -> String;
    let files: [(PathBuf, ConnectorOf, bool); 2] = [
        (resolve(cwd, "providers.json"), source_connector_of, false),
        (source_store_path(data_dir), store_connector_of, true),
    ];
    let mut pending = Vec::new();
    for (path, connector_of, private) in files {
        let Some(raw) = read_json_object(&path) else {
            continue;
        };
        let (next, changed) = remove_retired_entries(raw, connector_of);
        if changed {
            pending.push((path, next, private));
        }
    }
    if pending.is_empty() {
        return Vec::new();
    }
    let mut backed_up: Vec<PathBuf> = Vec::new();
    let result = (|| -> Result<(), io::Error> {
        for (path, _, _) in &pending {
            let mut backup = OsString::from(path.as_os_str());
            backup.push(".bak");
            fs::copy(path, PathBuf::from(backup))?;
            backed_up.push(path.clone());
        }
        for (path, next, private) in &pending {
            write_json_atomic(path, next, *private)?;
        }
        Ok(())
    })();
    if result.is_ok() {
        return pending.into_iter().map(|(path, _, _)| path).collect();
    }
    for path in backed_up {
        let mut backup = OsString::from(path.as_os_str());
        backup.push(".bak");
        let _ = fs::copy(PathBuf::from(backup), &path);
    }
    Vec::new()
}

/// All source references declared to the installation: environment, legacy `providers.json` and
/// the persistent data directory.
pub fn connector_source_refs(
    data_dir: &Path,
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> Vec<String> {
    let known = |source: &str| connector_by_id(connector_of_ref(source)).is_some();
    let declared_raw = env
        .get("KOU_CONNECTOR_SOURCES")
        .or_else(|| env.get("KOU_CONNECTOR_SOURCE"))
        .map(String::as_str)
        .unwrap_or("");
    let declared: Vec<String> = declared_raw
        .split(',')
        .map(|source| source.trim().to_owned())
        .filter(|source| !source.is_empty() && known(source))
        .collect();
    let stored: Vec<String> = super::persisted_provider_sources(cwd)
        .into_iter()
        .chain(persisted_data_dir_sources(data_dir))
        .map(|entry| {
            if entry.source.starts_with(&format!("{}:", entry.connector)) {
                entry.source
            } else {
                format!("{}:{}", entry.connector, entry.source)
            }
        })
        .filter(|source| known(source))
        .collect();
    let mut out: Vec<String> = Vec::new();
    for source in declared.into_iter().chain(stored) {
        if !out.contains(&source) {
            out.push(source);
        }
    }
    out
}

pub type ExtractFn<'a> = dyn Fn(&str, &str) -> Result<ConnectorCredential, ConnectorError> + 'a;
pub type ErrorFn<'a> = dyn Fn(&str, &str) + 'a;

pub struct ReadOriginOptions<'a> {
    pub data_dir: &'a Path,
    pub cwd: &'a Path,
    pub env: &'a BTreeMap<String, String>,
    pub home: &'a str,
    pub extract: Option<&'a ExtractFn<'a>>,
    pub on_error: Option<&'a ErrorFn<'a>>,
}

/// The sources the installation declared. A failing source is still returned so every use retries
/// it and reports its reason instead of falling back to an older key.
pub fn read_origin_sources(opts: &ReadOriginOptions<'_>) -> Vec<OriginSource> {
    let refs = connector_source_refs(opts.data_dir, opts.cwd, opts.env);
    let mut out = Vec::new();
    for source in refs {
        let connector = source.split(':').next().unwrap_or("").to_owned();
        if connector.is_empty() {
            continue;
        }
        let result = match opts.extract {
            Some(extract) => extract(&connector, &source),
            None => extract_credential(&connector, &source, opts.home),
        };
        match result {
            Ok(credential) => out.push(OriginSource {
                connector,
                source,
                credential: Some(credential),
            }),
            Err(error) => {
                if let Some(on_error) = opts.on_error {
                    on_error(&source, &error.to_string());
                }
                out.push(OriginSource {
                    connector,
                    source,
                    credential: None,
                });
            }
        }
    }
    out
}
