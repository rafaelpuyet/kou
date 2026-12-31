//! Live MCP manager shared with the gateway: inventory for `/mcp` and reconnects on manifest changes.
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::Value;
use tokio::sync::RwLock;

use crate::mcp::{
    McpInventoryItem, McpManager, mcp_file_configs, mcp_server_configs, merge_mcp_configs,
};

type SharedManager = Arc<RwLock<McpManager>>;
type ToolsRefresher = Arc<dyn Fn() + Send + Sync>;

static MANAGERS: OnceLock<Mutex<HashMap<PathBuf, SharedManager>>> = OnceLock::new();
static REFRESHERS: OnceLock<Mutex<HashMap<PathBuf, ToolsRefresher>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<PathBuf, SharedManager>> {
    MANAGERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn refreshers() -> &'static Mutex<HashMap<PathBuf, ToolsRefresher>> {
    REFRESHERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key_for(data_dir: &Path) -> PathBuf {
    std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf())
}

/// Registers the live manager of an installation, for the binary, hosts and tests.
pub fn install_mcp_manager(data_dir: &Path, manager: SharedManager) {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key_for(data_dir), manager);
}

/// Registers the callback that refreshes the runtime tool registry after reconnect.
pub fn install_tools_refresher(data_dir: &Path, refresher: Arc<dyn Fn() + Send + Sync>) {
    refreshers()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key_for(data_dir), refresher);
}

pub fn refresh_tools(data_dir: &Path) {
    let refresher = refreshers()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key_for(data_dir))
        .cloned();
    if let Some(refresher) = refresher {
        refresher();
    }
}

/// Removes the cached manager for a directory; tests that reuse it start clean.
pub fn forget_mcp_manager(data_dir: &Path) {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&key_for(data_dir));
    refreshers()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&key_for(data_dir));
}

fn manager_for(data_dir: &Path) -> Option<SharedManager> {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key_for(data_dir))
        .cloned()
}

pub async fn inventory(data_dir: &Path) -> Vec<McpInventoryItem> {
    let Some(manager) = manager_for(data_dir) else {
        return Vec::new();
    };
    manager.read().await.inventory()
}

pub fn is_loading(data_dir: &Path) -> bool {
    let Some(manager) = manager_for(data_dir) else {
        return false;
    };
    manager.try_write().is_err()
}

/// Reconnects the registered manager with the effective configs (config, env and manifest).
pub async fn reload_live(data_dir: &Path, cwd: Option<&Path>, raw_config: Option<&Value>) {
    let Some(manager) = manager_for(data_dir) else {
        return;
    };
    let env: BTreeMap<String, String> = std::env::vars().collect();
    let configured = mcp_server_configs(raw_config, &env);
    let manifest = mcp_file_configs(data_dir);
    let configs = merge_mcp_configs(&[configured, manifest]);
    let _ = cwd;
    manager.write().await.restart(&configs).await;
    refresh_tools(data_dir);
}
