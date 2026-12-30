//! MCP tools exposed through the tool registry: one adapter per discovered tool and a
//! policy-gated `mcp` dispatcher whose arguments carry server, tool and read-only flag.
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::RwLock;

use crate::tools::{Tool, ToolError, ToolOutput};

use super::manager::{McpManager, McpToolDescriptor};

fn result_text(result: &Value) -> String {
    if let Some(content) = result.get("content").and_then(Value::as_array) {
        let parts: Vec<String> = content
            .iter()
            .filter_map(|item| {
                if item.get("type").and_then(Value::as_str) == Some("text")
                    || item.get("text").is_some()
                {
                    item.get("text").and_then(Value::as_str).map(str::to_owned)
                } else {
                    None
                }
            })
            .collect();
        if !parts.is_empty() {
            return parts.join("\n");
        }
        if !content.is_empty() {
            return serde_json::to_string(content).unwrap_or_default();
        }
    }
    if let Some(structured) = result.get("structuredContent") {
        return serde_json::to_string(structured).unwrap_or_default();
    }
    match result {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// Turns a `tools/call` result into text, or an error when the server marked it as an error.
pub fn tool_result_text(result: &Value) -> Result<String, ToolError> {
    let is_error = result.get("isError").and_then(Value::as_bool) == Some(true);
    let text = result_text(result);
    if is_error {
        return Err(ToolError::Failed(if text.is_empty() {
            "MCP tool returned an error".to_owned()
        } else {
            text
        }));
    }
    Ok(text)
}

async fn run_descriptor(
    descriptor: &McpToolDescriptor,
    arguments: Value,
) -> Result<ToolOutput, ToolError> {
    let result = descriptor
        .call(arguments)
        .await
        .map_err(|error| ToolError::Failed(error.to_string()))?;
    Ok(ToolOutput::text(tool_result_text(&result)?))
}

/// One discovered MCP tool as a registry tool.
pub struct McpTool {
    descriptor: McpToolDescriptor,
    name: String,
}

impl McpTool {
    pub fn new(descriptor: McpToolDescriptor) -> Self {
        let name = format!("mcp__{}__{}", descriptor.server, descriptor.name);
        McpTool { descriptor, name }
    }

    pub fn descriptor(&self) -> &McpToolDescriptor {
        &self.descriptor
    }
}

impl Tool for McpTool {
    fn name(&self) -> &str {
        &self.name
    }

    fn description(&self) -> String {
        self.descriptor.description.clone().unwrap_or_default()
    }

    fn parameters(&self) -> Value {
        self.descriptor.input_schema.clone()
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move { run_descriptor(&self.descriptor, args).await })
    }
}

/// The `mcp` tool the policy gates: `{server, tool, readOnly, arguments}`. The policy reads the
/// top-level fields to apply per-server access and read-only rules before the call runs.
pub struct McpDispatchTool {
    manager: Arc<RwLock<McpManager>>,
}

impl McpDispatchTool {
    pub fn new(manager: Arc<RwLock<McpManager>>) -> Self {
        McpDispatchTool { manager }
    }
}

impl Tool for McpDispatchTool {
    fn name(&self) -> &str {
        "mcp"
    }

    fn description(&self) -> String {
        "Calls a tool on a configured MCP server.".to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "server": {"type": "string"},
                "tool": {"type": "string"},
                "readOnly": {"type": "boolean"},
                "arguments": {"type": "object"}
            },
            "required": ["server", "tool"]
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let server = args.get("server").and_then(Value::as_str).unwrap_or("");
            let tool = args.get("tool").and_then(Value::as_str).unwrap_or("");
            if server.is_empty() || tool.is_empty() {
                return Err(ToolError::Failed(
                    "mcp requires \"server\" and \"tool\"".to_owned(),
                ));
            }
            let arguments = args.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let descriptor = {
                let manager = self.manager.read().await;
                manager
                    .catalog()
                    .into_iter()
                    .find(|item| item.server == server && item.name == tool)
            }
            .ok_or_else(|| {
                ToolError::Failed(format!(
                    "MCP tool \"{tool}\" on server \"{server}\" is not available"
                ))
            })?;
            // A script reads the whole result, as the server sent it.
            let result = descriptor
                .call(arguments)
                .await
                .map_err(|error| ToolError::Failed(error.to_string()))?;
            Ok(ToolOutput::text(result.to_string()))
        })
    }
}

/// Registers one `McpTool` per descriptor, returning the names registered.
pub fn register_mcp_tools(
    registry: &mut crate::tools::ToolRegistry,
    descriptors: &[McpToolDescriptor],
) -> Result<Vec<String>, ToolError> {
    let mut names = Vec::with_capacity(descriptors.len());
    for descriptor in descriptors {
        let tool = McpTool::new(descriptor.clone());
        names.push(tool.name().to_owned());
        registry.register(Arc::new(tool))?;
    }
    Ok(names)
}
