//! MCP composition: configured servers, real stdio connections, live codemode catalog and
//! the reload watcher driven by `mcp.reload`.
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::Value;
use tokio::sync::RwLock;

use crate::app::app_mcp::{McpReloadWatch, McpWiring};
use crate::app::config::read_raw_config_sync;
use crate::codemode::{CatalogSource, CodemodeExternalTool, build_catalog};
use crate::mcp::{
    McpManager, McpServerConfig, TransportFactory, mcp_file_configs, mcp_server_configs,
    merge_mcp_configs,
};

/// Handles held by the composed runtime for MCP lifecycle and dynamic tools.
pub struct McpRuntime {
    pub manager: Arc<RwLock<McpManager>>,
    pub wiring: McpWiring,
    pub watch_stop: Arc<dyn Fn() + Send + Sync>,
}

/// Builds the manager; the factory is a test seam for a scripted transport.
pub fn new_manager(factory: Option<TransportFactory>) -> Arc<RwLock<McpManager>> {
    let manager = match factory {
        Some(factory) => McpManager::with_factory(factory),
        None => McpManager::new(),
    };
    Arc::new(RwLock::new(manager))
}

/// Effective server list: `MCP_SERVERS`, `kou.config.json` and `<dataDir>/mcp.json`.
pub fn server_configs(
    raw_config: &Value,
    data_dir: &Path,
    env: &BTreeMap<String, String>,
) -> Vec<McpServerConfig> {
    let configured = mcp_server_configs(Some(raw_config), env);
    let manifest = mcp_file_configs(data_dir);
    merge_mcp_configs(&[configured, manifest])
}

/// Reconnects every configured server, isolated per server.
pub async fn connect_mcp(manager: &Arc<RwLock<McpManager>>, configs: &[McpServerConfig]) {
    let mut guard = manager.write().await;
    guard.restart(configs).await;
}

/// Current discovered descriptors, or an empty list while the manager is busy.
pub async fn descriptors(manager: &Arc<RwLock<McpManager>>) -> Vec<crate::mcp::McpToolDescriptor> {
    let guard = manager.read().await;
    guard.catalog()
}

/// Codemode catalog reads the manager live so reconnects appear without rebuilding the tool.
pub fn catalog_source(manager: Arc<RwLock<McpManager>>) -> CatalogSource {
    Arc::new(move || {
        let descriptors = manager
            .try_read()
            .map(|guard| guard.catalog())
            .unwrap_or_default();
        let entries: Vec<CodemodeExternalTool> = descriptors
            .into_iter()
            .map(|tool| CodemodeExternalTool {
                server: tool.server,
                name: tool.name,
                description: tool.description,
                input_schema: Some(tool.input_schema),
                output_schema: tool.output_schema,
                read_only: tool.read_only,
            })
            .collect();
        build_catalog(&entries)
    })
}

/// Reload wiring: reads the manifest again, reconnects and keeps the catalog current.
pub fn build_runtime(
    manager: Arc<RwLock<McpManager>>,
    cwd: std::path::PathBuf,
    data_dir: std::path::PathBuf,
) -> McpRuntime {
    let reload_manager = manager.clone();
    let reload_cwd = cwd.clone();
    let reload_data_dir = data_dir.clone();
    let connect_all: crate::app::ConnectAllFn = Arc::new(move || {
        let manager = reload_manager.clone();
        let cwd = reload_cwd.clone();
        let data_dir = reload_data_dir.clone();
        Box::pin(async move {
            let raw_config = read_raw_config_sync(&cwd);
            let env: BTreeMap<String, String> = std::env::vars().collect();
            let configs = server_configs(&raw_config, &data_dir, &env);
            connect_mcp(&manager, &configs).await;
            crate::gateway::mcp_live::refresh_tools(&data_dir);
            Ok(())
        }) as BoxFuture<'static, Result<(), String>>
    });
    let stop_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_for_wiring = stop_flag.clone();
    let wiring = McpWiring::new(
        connect_all,
        Arc::new(move || {
            stop_for_wiring.store(true, std::sync::atomic::Ordering::SeqCst);
        }),
    );
    let watch_stop = McpReloadWatch::new(wiring.clone()).start(data_dir);
    McpRuntime {
        manager,
        wiring,
        watch_stop,
    }
}

/// Closes every MCP connection.
pub async fn close(manager: &Arc<RwLock<McpManager>>) {
    manager.write().await.close().await;
}
