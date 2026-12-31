//! Which official clients the person lets Kou use, what they report and the sessions that are alive.
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use futures_util::stream::BoxStream;
use serde_json::{Map, Value};

use super::antigravity_home::keep_installation;
use super::client::{
    NativeClient, NativeClientId, NativeLimits, NativeModel, NativeSession, NativeStatus,
};
use super::registry::official_client;
use crate::llm::catalog::ProviderCatalog;
use crate::llm::messages::ChatMessage;
use crate::llm::provider_plan::ProviderOptions;
use crate::llm::stream::StreamError;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ClientSettings {
    pub enabled: bool,
}

struct AccessState {
    stored: Map<String, Value>,
    data_dir: Option<PathBuf>,
    status: HashMap<String, (Instant, NativeStatus)>,
    models: HashMap<String, (Instant, Vec<NativeModel>)>,
    limits: HashMap<String, (Instant, NativeLimits)>,
}

static ACCESS: OnceLock<Mutex<AccessState>> = OnceLock::new();

fn access() -> &'static Mutex<AccessState> {
    ACCESS.get_or_init(|| {
        Mutex::new(AccessState {
            stored: Map::new(),
            data_dir: None,
            status: HashMap::new(),
            models: HashMap::new(),
            limits: HashMap::new(),
        })
    })
}

fn path_of(data_dir: &Path) -> PathBuf {
    data_dir.join("official-clients.json")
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

pub fn clear_caches() {
    let mut state = access()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state.status.clear();
    state.models.clear();
    state.limits.clear();
}

pub fn ensure_loaded(data_dir: &Path) {
    let loaded = access()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .data_dir
        .as_deref()
        == Some(data_dir);
    if !loaded {
        load_client_settings(data_dir);
    }
}

pub fn load_client_settings(data_dir: &Path) {
    let stored = read_object(&path_of(data_dir));
    {
        let mut state = access()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.stored = stored;
        state.data_dir = Some(data_dir.to_path_buf());
    }
    keep_installation(data_dir);
    clear_caches();
}

fn record_of(value: Option<&Value>) -> &Map<String, Value> {
    static EMPTY: OnceLock<Map<String, Value>> = OnceLock::new();
    value
        .and_then(Value::as_object)
        .unwrap_or_else(|| EMPTY.get_or_init(Map::new))
}

pub fn client_settings(id: NativeClientId) -> ClientSettings {
    let state = access()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let saved = record_of(state.stored.get(id.as_str()));
    ClientSettings {
        enabled: saved.get("enabled").and_then(Value::as_bool) == Some(true),
    }
}

pub fn save_client_settings(data_dir: &Path, id: NativeClientId, enabled: bool) {
    let path = path_of(data_dir);
    let mut file = read_to_update(&path);
    let mut record = record_of(file.get(id.as_str())).clone();
    record.insert("enabled".to_owned(), Value::Bool(enabled));
    file.insert(id.as_str().to_owned(), Value::Object(record));
    if let Ok(mut text) = serde_json::to_string_pretty(&Value::Object(file.clone())) {
        text.push('\n');
        let _ = crate::atomic::write_atomic(&path, &text);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
    }
    {
        let mut state = access()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.stored = file;
        state.data_dir = Some(data_dir.to_path_buf());
        state.status.clear();
        state.models.clear();
        state.limits.clear();
    }
    if !enabled {
        close_clients(Some(id));
    }
}

/// The client a provider name stands for, once the person has decided on it.
pub fn chosen_client(provider: &str) -> Option<Arc<dyn NativeClient>> {
    let has = access()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .stored
        .contains_key(provider);
    if !has {
        return None;
    }
    official_client(provider)
}

pub fn client_disabled(client: &dyn NativeClient) -> Option<String> {
    if client_settings(client.id()).enabled {
        None
    } else {
        Some(format!(
            "{} is turned off in this installation",
            client.label()
        ))
    }
}

/// The official client that answers a reference. A provider of the installation with that name wins.
pub fn official_client_for_ref(
    model: &str,
    catalog: &ProviderCatalog,
) -> Option<Arc<dyn NativeClient>> {
    let (prefix, _) = crate::llm::catalog::split_model_id(model);
    let prefix = prefix?;
    let client = chosen_client(&prefix)?;
    if catalog.contains_key(client.id().as_str()) {
        return None;
    }
    Some(client)
}

pub fn official_client_for_options(
    options: &ProviderOptions,
    catalog: &ProviderCatalog,
) -> Option<Arc<dyn NativeClient>> {
    let manual = options
        .name
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
        || options
            .base_url
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
        || options
            .api_key
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty());
    if manual {
        return None;
    }
    official_client_for_ref(&options.model, catalog)
}

struct LiveEntry {
    client: NativeClientId,
    session: Arc<dyn NativeSession>,
}

static LIVE: OnceLock<Mutex<BTreeMap<u64, LiveEntry>>> = OnceLock::new();
static NEXT_LIVE: AtomicU64 = AtomicU64::new(1);

fn live() -> &'static Mutex<BTreeMap<u64, LiveEntry>> {
    LIVE.get_or_init(|| Mutex::new(BTreeMap::new()))
}

struct TrackedSession {
    key: u64,
    client: NativeClientId,
    inner: Arc<dyn NativeSession>,
}

impl NativeSession for TrackedSession {
    fn read(&self) -> BoxStream<'_, Result<super::client::NativeEvent, StreamError>> {
        self.inner.read()
    }

    fn answer(&self, results: Vec<super::client::NativeToolResult>) {
        self.inner.answer(results);
    }

    fn resume(
        &self,
        messages: Vec<ChatMessage>,
        results: Vec<super::client::NativeToolResult>,
    ) -> bool {
        let disabled = official_client(self.client.as_str())
            .map(|client| client_disabled(client.as_ref()).is_some())
            .unwrap_or(false);
        !disabled && self.inner.resume(messages, results)
    }

    fn can_resume(&self) -> bool {
        self.inner.can_resume()
    }

    fn interrupt(&self) -> bool {
        self.inner.interrupt()
    }

    fn close(&self) {
        if let Ok(mut map) = live().lock() {
            map.remove(&self.key);
        }
        self.inner.close();
    }
}

pub fn register_live(
    client: NativeClientId,
    session: Arc<dyn NativeSession>,
) -> Arc<dyn NativeSession> {
    let key = NEXT_LIVE.fetch_add(1, Ordering::SeqCst);
    let tracked: Arc<dyn NativeSession> = Arc::new(TrackedSession {
        key,
        client,
        inner: session,
    });
    if let Ok(mut map) = live().lock() {
        map.insert(
            key,
            LiveEntry {
                client,
                session: tracked.clone(),
            },
        );
    }
    tracked
}

/// Ends what is running in the clients: one that was turned off, or all of them at shutdown.
pub fn close_clients(id: Option<NativeClientId>) {
    let sessions: Vec<Arc<dyn NativeSession>> = {
        let map = live()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.values()
            .filter(|entry| id.is_none_or(|wanted| entry.client == wanted))
            .map(|entry| entry.session.clone())
            .collect()
    };
    for session in sessions {
        session.close();
    }
}

mod clients;
pub use clients::{client_limits, client_models, client_status};
