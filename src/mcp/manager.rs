//! MCP server manager: connects configured servers, discovers their tools and keeps the last
//! known catalog when a server goes down. Transport failures are retried once at connect; a
//! tool call is only retried when the tool is declared read-only or the server lost its session.
use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};

use super::client::{McpClient, McpError, McpToolInfo};
use super::config::{McpServerConfig, McpTransport};
use super::http::HttpTransport;
use super::transport::{StdioTransport, Transport};

const CONNECT_ATTEMPTS: usize = 2;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);

pub type TransportFactory =
    Arc<dyn Fn(&McpServerConfig) -> Result<Box<dyn Transport>, McpError> + Send + Sync>;

fn default_factory() -> TransportFactory {
    Arc::new(|config| match config.transport {
        McpTransport::Stdio => {
            StdioTransport::spawn(config).map(|transport| Box::new(transport) as Box<dyn Transport>)
        }
        McpTransport::Http => HttpTransport::new(config, DEFAULT_TIMEOUT)
            .map(|transport| Box::new(transport) as Box<dyn Transport>),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct McpInventoryItem {
    pub name: String,
    pub active: bool,
    pub tools: Vec<String>,
}

#[derive(Clone)]
pub struct McpToolDescriptor {
    pub server: String,
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
    pub output_schema: Option<Value>,
    pub annotations: Option<Value>,
    pub read_only: bool,
    endpoint: Arc<McpEndpoint>,
}

impl McpToolDescriptor {
    pub async fn call(&self, arguments: Value) -> Result<Value, McpError> {
        self.endpoint
            .call(&self.name, arguments, self.read_only)
            .await
    }
}

impl std::fmt::Debug for McpToolDescriptor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpToolDescriptor")
            .field("server", &self.server)
            .field("name", &self.name)
            .field("read_only", &self.read_only)
            .finish()
    }
}

struct EndpointState {
    config: McpServerConfig,
    client: Option<McpClient>,
}

struct McpEndpoint {
    factory: TransportFactory,
    timeout: Duration,
    state: tokio::sync::Mutex<EndpointState>,
    active: AtomicBool,
}

impl McpEndpoint {
    fn new(config: McpServerConfig, factory: TransportFactory, timeout: Duration) -> Self {
        McpEndpoint {
            factory,
            timeout,
            state: tokio::sync::Mutex::new(EndpointState {
                config,
                client: None,
            }),
            active: AtomicBool::new(false),
        }
    }

    async fn update_config(&self, config: McpServerConfig) {
        self.state.lock().await.config = config;
    }

    fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }

    async fn open(&self, state: &mut EndpointState) -> Result<Vec<McpToolInfo>, McpError> {
        if let Some(mut old) = state.client.take() {
            self.active.store(false, Ordering::SeqCst);
            let _ = old.close().await;
        }
        let transport = (self.factory)(&state.config)?;
        let mut client = McpClient::new(transport, self.timeout);
        if let Err(error) = client.initialize().await {
            let _ = client.close().await;
            return Err(error);
        }
        let tools = match client.list_tools().await {
            Ok(tools) => tools,
            Err(error) => {
                let _ = client.close().await;
                return Err(error);
            }
        };
        state.client = Some(client);
        self.active.store(true, Ordering::SeqCst);
        Ok(tools)
    }

    async fn connect_slot(&self, state: &mut EndpointState) -> Result<Vec<McpToolInfo>, McpError> {
        let mut last = None;
        for attempt in 0..CONNECT_ATTEMPTS {
            match self.open(state).await {
                Ok(tools) => return Ok(tools),
                Err(error) => {
                    let retry = error.is_connection_error() && attempt + 1 < CONNECT_ATTEMPTS;
                    last = Some(error);
                    if !retry {
                        break;
                    }
                }
            }
        }
        Err(last.unwrap_or_else(|| McpError::Failed("MCP connection failed".to_owned())))
    }

    async fn connect(&self) -> Result<Vec<McpToolInfo>, McpError> {
        let mut guard = self.state.lock().await;
        self.connect_slot(&mut guard).await
    }

    async fn call(&self, tool: &str, arguments: Value, read_only: bool) -> Result<Value, McpError> {
        let mut guard = self.state.lock().await;
        let state = &mut *guard;
        let server = state.config.name.clone();
        if state.client.is_none() {
            self.connect_slot(state).await.map_err(|error| {
                McpError::Transport(format!(
                    "MCP server \"{server}\" is not responding ({error}). Its tools stay available; call again once the server is back."
                ))
            })?;
        }
        let arguments = if arguments.is_null() {
            json!({})
        } else {
            arguments
        };
        let result = state
            .client
            .as_mut()
            .expect("connected client")
            .call_tool(tool, arguments.clone())
            .await;
        match result {
            Ok(value) => Ok(value),
            Err(error) if error.is_connection_error() || error.is_session_lost() => {
                let session_lost = error.is_session_lost();
                let reason = error.to_string();
                if let Some(mut broken) = state.client.take() {
                    self.active.store(false, Ordering::SeqCst);
                    let _ = broken.close().await;
                }
                if !read_only && !session_lost {
                    return Err(McpError::Failed(format!(
                        "MCP server \"{server}\" is not responding ({reason}) while running \"{tool}\". It was not retried because the tool is not declared read-only: it may have run, so check its effect before calling again."
                    )));
                }
                if let Err(connect_error) = self.connect_slot(state).await {
                    return Err(McpError::Transport(format!(
                        "MCP server \"{server}\" is not responding ({connect_error}). Its tools stay available; call again once the server is back."
                    )));
                }
                let retry = state
                    .client
                    .as_mut()
                    .expect("reconnected client")
                    .call_tool(tool, arguments)
                    .await;
                match retry {
                    Ok(value) => Ok(value),
                    Err(retry_error) if retry_error.is_connection_error() => {
                        if let Some(mut broken) = state.client.take() {
                            self.active.store(false, Ordering::SeqCst);
                            let _ = broken.close().await;
                        }
                        Err(McpError::Transport(format!(
                            "MCP server \"{server}\" is not responding ({retry_error}). Its tools stay available; call again once the server is back."
                        )))
                    }
                    Err(retry_error) => Err(retry_error),
                }
            }
            Err(error) => Err(error),
        }
    }

    async fn close(&self) {
        let mut state = self.state.lock().await;
        if let Some(mut client) = state.client.take() {
            self.active.store(false, Ordering::SeqCst);
            let _ = client.close().await;
        }
    }
}

struct ServerEntry {
    config: McpServerConfig,
    endpoint: Arc<McpEndpoint>,
    catalog: Vec<McpToolDescriptor>,
}

pub struct McpManager {
    factory: TransportFactory,
    timeout: Duration,
    servers: BTreeMap<String, ServerEntry>,
}

impl McpManager {
    pub fn new() -> Self {
        McpManager {
            factory: default_factory(),
            timeout: DEFAULT_TIMEOUT,
            servers: BTreeMap::new(),
        }
    }

    pub fn with_factory(factory: TransportFactory) -> Self {
        McpManager {
            factory,
            timeout: DEFAULT_TIMEOUT,
            servers: BTreeMap::new(),
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Connects to every configured server. Failures are isolated per server and keep the
    /// last successful catalog, if any.
    pub async fn connect(&mut self, configs: &[McpServerConfig]) {
        for config in configs {
            if let Err(error) = self.add_server(config.clone()).await {
                let kept = self
                    .servers
                    .get(&config.name)
                    .map(|entry| entry.catalog.len())
                    .unwrap_or(0);
                let suffix = if kept > 0 {
                    format!("; keeping {kept} tool(s) from the last successful connection")
                } else {
                    String::new()
                };
                crate::log_warn!("[mcp] {}: not connected ({error}){suffix}", config.name);
            }
        }
    }

    pub async fn add_server(&mut self, config: McpServerConfig) -> Result<(), McpError> {
        let endpoint = if let Some(entry) = self.servers.get(&config.name) {
            entry.endpoint.update_config(config.clone()).await;
            entry.endpoint.clone()
        } else {
            let endpoint = Arc::new(McpEndpoint::new(
                config.clone(),
                self.factory.clone(),
                self.timeout,
            ));
            self.servers.insert(
                config.name.clone(),
                ServerEntry {
                    config: config.clone(),
                    endpoint: endpoint.clone(),
                    catalog: Vec::new(),
                },
            );
            endpoint
        };
        let tools = endpoint.connect().await?;
        crate::log_info!("[mcp] {}: connected ({} tools)", config.name, tools.len());
        let catalog = tools
            .into_iter()
            .map(|tool| McpToolDescriptor {
                server: config.name.clone(),
                name: tool.name,
                description: tool.description,
                input_schema: tool.input_schema,
                output_schema: tool.output_schema,
                annotations: tool.annotations,
                read_only: tool.read_only,
                endpoint: endpoint.clone(),
            })
            .collect();
        if let Some(entry) = self.servers.get_mut(&config.name) {
            entry.config = config;
            entry.catalog = catalog;
        }
        Ok(())
    }

    pub async fn remove_server(&mut self, name: &str) -> bool {
        match self.servers.remove(name) {
            Some(entry) => {
                entry.endpoint.close().await;
                true
            }
            None => false,
        }
    }

    pub fn catalog(&self) -> Vec<McpToolDescriptor> {
        self.servers
            .values()
            .flat_map(|entry| entry.catalog.iter().cloned())
            .collect()
    }

    pub fn descriptors_for(&self, server: &str) -> Vec<McpToolDescriptor> {
        self.servers
            .iter()
            .filter(|(name, _)| name.as_str() == server)
            .flat_map(|(_, entry)| entry.catalog.iter().cloned())
            .collect()
    }

    pub fn inventory(&self) -> Vec<McpInventoryItem> {
        self.servers
            .iter()
            .map(|(name, entry)| McpInventoryItem {
                name: name.clone(),
                active: entry.endpoint.is_active(),
                tools: entry.catalog.iter().map(|tool| tool.name.clone()).collect(),
            })
            .collect()
    }

    pub fn tool_count(&self) -> usize {
        self.servers.values().map(|entry| entry.catalog.len()).sum()
    }

    pub async fn close(&mut self) {
        for entry in self.servers.values() {
            entry.endpoint.close().await;
        }
        self.servers.clear();
    }

    pub async fn restart(&mut self, configs: &[McpServerConfig]) {
        self.close().await;
        self.connect(configs).await;
    }
}

impl Default for McpManager {
    fn default() -> Self {
        McpManager::new()
    }
}
