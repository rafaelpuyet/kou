//! App bootstrap: config, data folders, instance lock, sessions, defaults, policy and state.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::config::{Config, ensure_data_dirs, load_config};
use crate::integrations::GoogleService;
use crate::memory::{MemoryOptions, memory_dir_for, profile_dir};
use crate::routine::{ensure_internal_routine_jobs, seed_default_routine_jobs};
use crate::session::SessionStore;
use crate::storage::open_db;
use crate::telemetry::{TelemetryOptions, TelemetryService};
use crate::tools::Policy;

use super::app_state::{AppState, create_app_state};
use super::lock::{InstanceLock, acquire_instance_lock};
use super::models::restore_accounts_with;
use super::policy_from_config;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryLimitConfig {
    pub user: u64,
    pub memory: u64,
}

/// Bootstrapped app state shared by every subsystem.
pub struct AppBase {
    pub config: Config,
    pub data_dir: PathBuf,
    pub cwd: PathBuf,
    pub telemetry: Arc<TelemetryService>,
    release_lock: Arc<dyn Fn() + Send + Sync>,
    lock: Arc<Mutex<Option<InstanceLock>>>,
    pub memory_limits: MemoryLimitConfig,
    pub shared_memory_dir: String,
    pub memory_opts: MemoryOptions,
    pub memory_root: PathBuf,
    pub policy: Policy,
    pub google: Arc<GoogleService>,
    pub provisioning_enabled: bool,
    pub state: AppState,
}

impl AppBase {
    /// Releases the instance lock once; repeated calls are harmless.
    pub fn release_instance_lock(&self) {
        if let Ok(mut guard) = self.lock.lock() {
            drop(guard.take());
        }
        (self.release_lock)();
    }

    /// True while this base still holds the lock (useful in shutdown tests).
    pub fn holds_instance_lock(&self) -> bool {
        self.lock
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }
}

fn process_env() -> BTreeMap<String, String> {
    std::env::vars().collect()
}

/// Boots the app in the current working directory with the process environment.
pub fn bootstrap_app() -> Result<AppBase, String> {
    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
    let config = load_config(&cwd).map_err(|error| error.to_string())?;
    bootstrap_app_with(&cwd, config, &process_env())
}

/// Boots the app in an explicit working directory.
pub fn bootstrap_app_in(cwd: &Path) -> Result<AppBase, String> {
    let config = load_config(cwd).map_err(|error| error.to_string())?;
    bootstrap_app_with(cwd, config, &process_env())
}

/// Boots the app with an injected config and environment.
pub fn bootstrap_app_with(
    cwd: &Path,
    config: Config,
    env: &BTreeMap<String, String>,
) -> Result<AppBase, String> {
    let timezone = crate::config::resolve_timezone(&config.timezone);
    crate::util::timezone::set_timezone(&timezone);
    let data_dir = ensure_data_dirs(&config, cwd).map_err(|error| error.to_string())?;

    let telemetry = Arc::new(TelemetryService::new(TelemetryOptions::new(&data_dir)));
    let instance_lock = acquire_instance_lock(&data_dir)?;
    let lock = Arc::new(Mutex::new(Some(instance_lock)));
    let release_lock: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});

    let store = SessionStore::open(open_db(&data_dir).map_err(|error| error.to_string())?);
    store.ensure_sessions().map_err(|error| error.to_string())?;
    let memory_limits = MemoryLimitConfig {
        user: config.memory.user_char_limit,
        memory: config.memory.memory_char_limit,
    };
    let shared_memory_dir = config.memory_dir.trim().to_owned();
    let memory_opts = if shared_memory_dir.is_empty() {
        MemoryOptions::default()
    } else {
        MemoryOptions::with_dir(shared_memory_dir.clone())
    };
    let memory_root = profile_dir(&data_dir);
    let _ = std::fs::create_dir_all(memory_dir_for(&data_dir, &memory_opts));

    if let Err(error) = seed_default_routine_jobs(&data_dir) {
        crate::log_warn!("[routine] could not seed defaults: {error}");
    }
    if let Err(error) = ensure_internal_routine_jobs(&data_dir) {
        crate::log_warn!("[routine] could not ensure internals: {error}");
    }

    let policy = policy_from_config(&config, &data_dir);
    let google = Arc::new(GoogleService::from_env(&data_dir));
    let _ = crate::connectors::prune_removed_connector_entries(cwd, &data_dir);
    restore_accounts_with(
        &data_dir,
        cwd,
        env,
        &crate::connectors::user_home(|name| env.get(name).cloned()),
    );
    let provisioning_enabled = !env.contains_key("NODE_TEST_CONTEXT");
    let state = create_app_state(&config, &data_dir);
    Ok(AppBase {
        config,
        data_dir,
        cwd: cwd.to_path_buf(),
        telemetry,
        release_lock,
        lock,
        memory_limits,
        shared_memory_dir,
        memory_opts,
        memory_root,
        policy,
        google,
        provisioning_enabled,
        state,
    })
}

/// Ensures sessions exist on an already prepared data folder.
pub fn ensure_data_sessions(data_dir: &Path) -> Result<(), String> {
    let store = SessionStore::open(open_db(data_dir).map_err(|error| error.to_string())?);
    store
        .ensure_sessions()
        .map(|_| ())
        .map_err(|error| error.to_string())
}
