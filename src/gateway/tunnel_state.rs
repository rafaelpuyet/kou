//! Tunnel runtime registry, persisted remote-access choice and config defaults.
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use kou_protocol::TunnelStatus;
use serde_json::{Map, Value};

use super::router::GatewayState;
use crate::atomic::write_atomic;
use crate::config::{CONFIG_FILE, read_config_file};
use crate::update::BoxFuture;

struct CancelInner {
    flag: AtomicBool,
    notify: tokio::sync::Notify,
}

/// Cancellation signal handed to a tunnel runner; aborting resolves `cancelled()`.
#[derive(Clone)]
pub struct TunnelCancel(Arc<CancelInner>);

impl TunnelCancel {
    fn new() -> Self {
        TunnelCancel(Arc::new(CancelInner {
            flag: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        }))
    }

    fn cancel(&self) {
        self.0.flag.store(true, Ordering::SeqCst);
        self.0.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.flag.load(Ordering::SeqCst)
    }

    pub async fn cancelled(&self) {
        let notified = self.0.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

pub type TunnelReady = Arc<dyn Fn(String) + Send + Sync>;
pub type TunnelRunner =
    Arc<dyn Fn(PathBuf, u16, TunnelCancel, TunnelReady) -> BoxFuture<'static, ()> + Send + Sync>;

pub(crate) struct TunnelRuntime {
    enabled: bool,
    url: Option<String>,
    public_url: Option<String>,
    port: u16,
    configured: bool,
    generation: u64,
    cancel: Option<TunnelCancel>,
    runner: Option<TunnelRunner>,
}

pub(crate) type SharedRuntime = Arc<Mutex<TunnelRuntime>>;

static RUNTIMES: OnceLock<Mutex<HashMap<PathBuf, SharedRuntime>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<PathBuf, SharedRuntime>> {
    RUNTIMES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn dir_key(data_dir: &Path) -> PathBuf {
    std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf())
}

fn key_for(state: &GatewayState) -> PathBuf {
    match &state.data_dir {
        Some(data_dir) => dir_key(data_dir),
        None => PathBuf::from(format!("instance:{}", state.instance_id)),
    }
}

fn choice_path(data_dir: &Path) -> PathBuf {
    data_dir.join("push").join("remote-access.json")
}

fn read_choice(path: &Path) -> Option<Map<String, Value>> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(Map::new()),
        Err(_) => return None,
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

/// Persists the person's remote-access choice, backing up an unreadable file first.
pub fn save_remote_access(data_dir: &Path, enabled: bool) -> Result<(), String> {
    let path = choice_path(data_dir);
    let mut map = match read_choice(&path) {
        Some(map) => map,
        None => {
            let _ = fs::copy(&path, path.with_file_name("remote-access.json.invalid.bak"));
            Map::new()
        }
    };
    map.insert("enabled".to_owned(), Value::Bool(enabled));
    let mut text = serde_json::to_string(&Value::Object(map)).map_err(|error| error.to_string())?;
    text.push('\n');
    write_atomic(&path, &text).map_err(|error| error.to_string())
}

/// The saved choice wins over the configured default; an unreadable one counts as off.
pub fn remote_access_enabled(
    data_dir: Option<&Path>,
    open_tunnel: bool,
    public_url: Option<&str>,
) -> bool {
    if public_url.is_some() {
        return false;
    }
    let Some(data_dir) = data_dir else {
        return open_tunnel;
    };
    let Some(saved) = read_choice(&choice_path(data_dir)) else {
        return false;
    };
    match saved.get("enabled").and_then(Value::as_bool) {
        Some(enabled) => enabled,
        None => open_tunnel,
    }
}

fn configured_access(state: &GatewayState) -> (Option<String>, bool) {
    let Some(cwd) = state.cwd.as_deref() else {
        return (None, false);
    };
    let Ok(raw) = read_config_file(&cwd.join(CONFIG_FILE)) else {
        return (None, false);
    };
    let push = raw
        .get("gateway")
        .and_then(Value::as_object)
        .and_then(|gateway| gateway.get("push"))
        .and_then(Value::as_object);
    let public_url = push
        .and_then(|push| push.get("publicUrl"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let open_tunnel = push
        .and_then(|push| push.get("openTunnel"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    (public_url, open_tunnel)
}

fn default_runner(
    data_dir: PathBuf,
    port: u16,
    cancel: TunnelCancel,
    ready: TunnelReady,
) -> BoxFuture<'static, ()> {
    Box::pin(super::tunnel::run_default(data_dir, port, cancel, ready))
}

pub(crate) fn start_tunnel(state: &GatewayState, runtime: &SharedRuntime) {
    let needs_spawn = {
        let guard = runtime.lock().unwrap_or_else(|p| p.into_inner());
        guard.cancel.is_none()
    };
    if !needs_spawn {
        return;
    }
    let (runner, cancel, port, generation, data_dir) = {
        let mut guard = runtime.lock().unwrap_or_else(|p| p.into_inner());
        let runner = guard
            .runner
            .clone()
            .unwrap_or_else(|| Arc::new(default_runner));
        let cancel = TunnelCancel::new();
        guard.cancel = Some(cancel.clone());
        guard.generation = guard.generation.wrapping_add(1);
        (
            runner,
            cancel,
            guard.port,
            guard.generation,
            state
                .data_dir
                .clone()
                .unwrap_or_else(|| PathBuf::from("data")),
        )
    };
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let ready_runtime = Arc::downgrade(runtime);
    let ready: TunnelReady = Arc::new(move |url: String| {
        let Some(runtime) = ready_runtime.upgrade() else {
            return;
        };
        let mut guard = runtime.lock().unwrap_or_else(|p| p.into_inner());
        if !guard.enabled || guard.generation != generation {
            return;
        }
        if guard.url.as_deref() == Some(url.as_str()) {
            return;
        }
        guard.url = Some(url);
    });
    handle.spawn(runner(data_dir, port, cancel, ready));
}

pub(crate) fn stop_tunnel(runtime: &SharedRuntime) {
    let mut guard = runtime.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(cancel) = guard.cancel.take() {
        cancel.cancel();
    }
    guard.generation = guard.generation.wrapping_add(1);
    guard.enabled = false;
    guard.url = guard.public_url.clone();
}

/// Registers the tunnel runner and bound port of an installation, for hosts and tests.
pub fn install_tunnel_runner(data_dir: &Path, port: u16, runner: TunnelRunner) {
    let key = dir_key(data_dir);
    let mut guard = registry().lock().unwrap_or_else(|p| p.into_inner());
    let runtime = guard.entry(key).or_insert_with(|| {
        Arc::new(Mutex::new(TunnelRuntime {
            enabled: false,
            url: None,
            public_url: None,
            port,
            configured: false,
            generation: 0,
            cancel: None,
            runner: None,
        }))
    });
    let mut runtime = runtime.lock().unwrap_or_else(|p| p.into_inner());
    runtime.runner = Some(runner);
    runtime.port = port;
}

/// Forgets the tunnel runtime of a directory; tests that reuse it start clean.
pub fn forget_tunnel(data_dir: &Path) {
    let key = dir_key(data_dir);
    if let Some(runtime) = registry()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(&key)
    {
        stop_tunnel(&runtime);
    }
}

pub(crate) fn announce_pairing(state: &GatewayState) -> Option<super::devices::PairCode> {
    state.pairing.as_ref()?.announce_pairing()
}

pub(crate) fn status_for(state: &GatewayState, runtime: &SharedRuntime) -> TunnelStatus {
    let (available, enabled, url) = {
        let guard = runtime.lock().unwrap_or_else(|p| p.into_inner());
        (guard.public_url.is_none(), guard.enabled, guard.url.clone())
    };
    let current = state
        .pairing
        .as_ref()
        .and_then(|pairing| pairing.current_pair_code())
        .or_else(|| announce_pairing(state));
    TunnelStatus {
        available,
        enabled,
        url,
        code: current.as_ref().map(|code| code.code.clone()),
        expires_at: current.as_ref().map(|code| code.expires_at),
    }
}

pub(crate) fn has_fixed_public_url(runtime: &SharedRuntime) -> bool {
    runtime
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .public_url
        .is_some()
}

pub(crate) fn set_enabled(runtime: &SharedRuntime, enabled: bool) {
    runtime.lock().unwrap_or_else(|p| p.into_inner()).enabled = enabled;
}

/// The public address currently served to paired devices, fixed or tunneled.
pub(crate) fn current_url(state: &GatewayState) -> Option<String> {
    let runtime = runtime_for(state);
    let guard = runtime.lock().unwrap_or_else(|p| p.into_inner());
    guard.url.clone()
}

pub(crate) fn runtime_for(state: &GatewayState) -> SharedRuntime {
    let key = key_for(state);
    let existing = registry()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&key)
        .cloned();
    if let Some(runtime) = existing {
        install_config_once(state, &runtime);
        return runtime;
    }
    let runtime = Arc::new(Mutex::new(TunnelRuntime {
        enabled: false,
        url: None,
        public_url: None,
        port: 8788,
        configured: false,
        generation: 0,
        cancel: None,
        runner: None,
    }));
    let chosen = {
        let mut guard = registry().lock().unwrap_or_else(|p| p.into_inner());
        guard.entry(key).or_insert_with(|| runtime.clone()).clone()
    };
    install_config_once(state, &chosen);
    chosen
}

fn install_config_once(state: &GatewayState, runtime: &SharedRuntime) {
    let needs_config = {
        let mut guard = runtime.lock().unwrap_or_else(|p| p.into_inner());
        if guard.configured {
            false
        } else {
            guard.configured = true;
            true
        }
    };
    if !needs_config {
        return;
    }
    let (public_url, open_tunnel) = configured_access(state);
    let enabled = remote_access_enabled(
        state.data_dir.as_deref(),
        open_tunnel,
        public_url.as_deref(),
    );
    {
        let mut guard = runtime.lock().unwrap_or_else(|p| p.into_inner());
        guard.public_url = public_url.clone();
        guard.url = public_url;
        guard.enabled = enabled;
    }
    if enabled {
        start_tunnel(state, runtime);
    }
}
