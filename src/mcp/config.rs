//! MCP server configuration: `mcp.json` (flat, `servers` or `mcpServers`), `kou.config.json`
//! (`mcp` / `mcpServers`) and the `MCP_SERVERS` environment override. Later sources win by name.
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum McpTransport {
    Stdio,
    Http,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServerConfig {
    pub name: String,
    pub transport: McpTransport,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub env: Option<BTreeMap<String, String>>,
    pub cwd: Option<String>,
    pub url: Option<String>,
    pub headers: Option<BTreeMap<String, String>>,
}

fn string_map(value: &Value) -> Option<BTreeMap<String, String>> {
    let Value::Object(map) = value else {
        return None;
    };
    let mut out = BTreeMap::new();
    for (key, item) in map {
        out.insert(key.clone(), item.as_str()?.to_owned());
    }
    Some(out)
}

fn js_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Null => "null".to_owned(),
        other => other.to_string(),
    }
}

fn normalize(name: &str, value: &Value) -> Option<McpServerConfig> {
    if let Value::String(text) = value {
        let url = text.trim();
        if url.is_empty() {
            return None;
        }
        return Some(McpServerConfig {
            name: name.to_owned(),
            transport: McpTransport::Http,
            command: None,
            args: None,
            env: None,
            cwd: None,
            url: Some(url.to_owned()),
            headers: None,
        });
    }
    let Value::Object(map) = value else {
        return None;
    };
    if let Some(command) = map.get("command").and_then(Value::as_str) {
        let command = command.trim();
        if !command.is_empty() {
            return Some(McpServerConfig {
                name: name.to_owned(),
                transport: McpTransport::Stdio,
                command: Some(command.to_owned()),
                args: map
                    .get("args")
                    .and_then(Value::as_array)
                    .map(|items| items.iter().map(js_string).collect()),
                env: map.get("env").and_then(string_map),
                cwd: map.get("cwd").and_then(Value::as_str).map(str::to_owned),
                url: None,
                headers: None,
            });
        }
    }
    let url = map
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if url.is_empty() {
        return None;
    }
    Some(McpServerConfig {
        name: name.to_owned(),
        transport: McpTransport::Http,
        command: None,
        args: None,
        env: None,
        cwd: None,
        url: Some(url.to_owned()),
        headers: map.get("headers").and_then(string_map),
    })
}

fn parse_source(value: &Value, out: &mut Vec<McpServerConfig>) {
    let Value::Object(root) = value else {
        return;
    };
    let inner = match (root.get("servers"), root.get("mcpServers")) {
        (Some(value), _) if !value.is_null() => Some(value),
        (_, Some(value)) if !value.is_null() => Some(value),
        _ => None,
    };
    let source = match inner {
        Some(Value::Object(map)) => map,
        _ => root,
    };
    for (name, value) in source {
        if let Some(config) = normalize(name, value) {
            out.push(config);
        }
    }
}

/// Parses one source map: flat `{ name: value }` or `{ servers: { ... } }` / `{ mcpServers: ... }`.
pub fn mcp_source_configs(value: &Value) -> Vec<McpServerConfig> {
    let mut out = Vec::new();
    parse_source(value, &mut out);
    out
}

fn dedupe(out: Vec<McpServerConfig>) -> Vec<McpServerConfig> {
    let mut merged: Vec<McpServerConfig> = Vec::new();
    for config in out {
        if let Some(existing) = merged.iter_mut().find(|item| item.name == config.name) {
            *existing = config;
        } else {
            merged.push(config);
        }
    }
    merged
}

/// Config from `MCP_SERVERS`, then `mcp` / `mcpServers` in the app config. Later entries win by name.
pub fn mcp_server_configs(
    raw_config: Option<&Value>,
    env: &BTreeMap<String, String>,
) -> Vec<McpServerConfig> {
    let mut out = Vec::new();
    if let Some(raw) = env
        .get("MCP_SERVERS")
        .map(|text| text.trim())
        .filter(|text| !text.is_empty())
        && let Ok(parsed) = serde_json::from_str::<Value>(raw)
    {
        parse_source(&parsed, &mut out);
    }
    if let Some(Value::Object(root)) = raw_config {
        for key in ["mcp", "mcpServers"] {
            if let Some(value) = root.get(key) {
                parse_source(value, &mut out);
            }
        }
    }
    dedupe(out)
}

/// Servers declared in `<dataDir>/mcp.json`. Missing or malformed files yield no servers.
pub fn mcp_file_configs(data_dir: &Path) -> Vec<McpServerConfig> {
    let Ok(raw) = fs::read_to_string(data_dir.join("mcp.json")) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    mcp_source_configs(&parsed)
}

/// Later lists win by name; a replaced entry keeps its original position.
pub fn merge_mcp_configs(lists: &[Vec<McpServerConfig>]) -> Vec<McpServerConfig> {
    let mut out: Vec<McpServerConfig> = Vec::new();
    for list in lists {
        for config in list {
            if let Some(existing) = out.iter_mut().find(|item| item.name == config.name) {
                *existing = config.clone();
            } else {
                out.push(config.clone());
            }
        }
    }
    out
}

pub fn manifest_path(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("mcp.json")
}
