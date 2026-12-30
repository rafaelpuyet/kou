//! Minimal MCP JSON-RPC 2.0 client: initialize, tools/list and tools/call with timeouts.
use std::time::Duration;

use serde_json::{Value, json};

use super::transport::Transport;

#[derive(Debug, thiserror::Error)]
pub enum McpError {
    #[error("MCP transport error: {0}")]
    Transport(String),
    #[error("MCP request timed out after {0:?}")]
    Timeout(Duration),
    #[error("MCP server error {code}: {message}")]
    Rpc { code: i64, message: String },
    #[error("MCP protocol error: {0}")]
    Protocol(String),
    #[error("MCP session was lost (HTTP 404); the request was not run")]
    SessionLost,
    #[error("{0}")]
    Failed(String),
}

impl McpError {
    /// True only for a transport failure (no response, timeout, dropped pipe), never for a
    /// JSON-RPC error answered by a reachable server.
    pub fn is_connection_error(&self) -> bool {
        matches!(self, McpError::Transport(_) | McpError::Timeout(_))
    }

    /// The server refused a session it no longer knows: the request did not run and is safe to retry.
    pub fn is_session_lost(&self) -> bool {
        matches!(self, McpError::SessionLost)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct McpToolInfo {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
    pub output_schema: Option<Value>,
    pub annotations: Option<Value>,
    pub read_only: bool,
}

fn parse_tool(value: &Value) -> Option<McpToolInfo> {
    let name = value.get("name").and_then(Value::as_str)?;
    if name.is_empty() {
        return None;
    }
    let annotations = value.get("annotations").cloned();
    let read_only = annotations
        .as_ref()
        .and_then(|value| value.get("readOnlyHint"))
        .and_then(Value::as_bool)
        == Some(true);
    Some(McpToolInfo {
        name: name.to_owned(),
        description: value
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_owned),
        input_schema: value
            .get("inputSchema")
            .cloned()
            .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
        output_schema: value.get("outputSchema").cloned(),
        annotations,
        read_only,
    })
}

pub struct McpClient {
    transport: Box<dyn Transport>,
    next_id: u64,
    timeout: Duration,
}

impl McpClient {
    pub fn new(transport: Box<dyn Transport>, timeout: Duration) -> Self {
        McpClient {
            transport,
            next_id: 1,
            timeout,
        }
    }

    pub async fn notify(&mut self, method: &str, params: Value) -> Result<(), McpError> {
        self.transport
            .send(json!({"jsonrpc": "2.0", "method": method, "params": params}))
            .await
    }

    pub async fn request(&mut self, method: &str, params: Value) -> Result<Value, McpError> {
        let id = self.next_id;
        self.next_id += 1;
        self.transport
            .send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await?;
        let timeout = self.timeout;
        let transport = &mut self.transport;
        let wait = async move {
            loop {
                let message = transport.recv().await?;
                if message.get("id").and_then(Value::as_u64) != Some(id) {
                    continue;
                }
                if let Some(error) = message.get("error") {
                    let code = error.get("code").and_then(Value::as_i64).unwrap_or(-32603);
                    let text = error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown error")
                        .to_owned();
                    return Err(McpError::Rpc {
                        code,
                        message: text,
                    });
                }
                return Ok(message.get("result").cloned().unwrap_or(Value::Null));
            }
        };
        tokio::time::timeout(timeout, wait)
            .await
            .map_err(|_| McpError::Timeout(timeout))?
    }

    pub async fn initialize(&mut self) -> Result<Value, McpError> {
        let result = self
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "clientInfo": {"name": "kou", "version": env!("CARGO_PKG_VERSION")}
                }),
            )
            .await?;
        self.notify("notifications/initialized", json!({})).await?;
        Ok(result)
    }

    pub async fn list_tools(&mut self) -> Result<Vec<McpToolInfo>, McpError> {
        let result = self.request("tools/list", json!({})).await?;
        let tools = result
            .get("tools")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(parse_tool).collect())
            .unwrap_or_default();
        Ok(tools)
    }

    pub async fn call_tool(&mut self, name: &str, arguments: Value) -> Result<Value, McpError> {
        let arguments = if arguments.is_null() {
            json!({})
        } else {
            arguments
        };
        self.request("tools/call", json!({"name": name, "arguments": arguments}))
            .await
    }

    pub async fn close(&mut self) -> Result<(), McpError> {
        self.transport.close().await
    }
}
