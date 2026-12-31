//! MCP manifest editing from the admin surface: validate names, addresses, commands and access
//! rules, then rewrite `<dataDir>/mcp.json` atomically without ever exposing stored secrets.
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Map, Value};

use super::access::{McpAccessLookup, read_mcp_access};
use super::config::{
    McpServerConfig, McpTransport, manifest_path, mcp_file_configs, mcp_server_configs,
    merge_mcp_configs,
};
use super::manager::McpInventoryItem;
use super::manifest_validation::{
    DANGEROUS_KEYS, INPUT_KEYS, McpManifestError, parse_access_patch, parse_mcp_name,
    validate_args, validate_command, validate_string_map, validate_url,
};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAccessView {
    pub read_only: bool,
    pub ask: bool,
    pub tools: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum McpServerSource {
    Manifest,
    Config,
    Env,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerView {
    pub name: String,
    pub transport: McpTransport,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    pub has_env: bool,
    pub has_headers: bool,
    pub kou_access: McpAccessView,
    pub source: McpServerSource,
    pub active: bool,
    pub tools: Vec<String>,
}

struct ManifestContext {
    root: Map<String, Value>,
    key: Option<&'static str>,
    entries: Map<String, Value>,
}

impl ManifestContext {
    fn into_root(self) -> Map<String, Value> {
        match self.key {
            Some(key) => {
                let mut root = self.root;
                root.insert(key.to_owned(), Value::Object(self.entries));
                root
            }
            None => self.entries,
        }
    }
}

fn read_manifest(data_dir: &Path) -> Result<ManifestContext, McpManifestError> {
    let path = manifest_path(data_dir);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut root = Map::new();
            root.insert("mcpServers".to_owned(), Value::Object(Map::new()));
            return Ok(ManifestContext {
                root,
                key: Some("mcpServers"),
                entries: Map::new(),
            });
        }
        Err(_) => return Err(McpManifestError::new("mcp.json could not be read")),
    };
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|_| McpManifestError::new("mcp.json is not valid JSON"))?;
    let Value::Object(root) = parsed else {
        return Err(McpManifestError::new("mcp.json has to be a JSON object"));
    };
    if root
        .keys()
        .any(|key| DANGEROUS_KEYS.contains(&key.as_str()))
    {
        return Err(McpManifestError::new("invalid mcp.json"));
    }
    let has_servers = root.contains_key("servers");
    let has_mcp_servers = root.contains_key("mcpServers");
    if has_servers && has_mcp_servers {
        return Err(McpManifestError::new("ambiguous mcp.json"));
    }
    if has_servers || has_mcp_servers {
        let key = if has_servers { "servers" } else { "mcpServers" };
        let Some(Value::Object(inner)) = root.get(key).cloned() else {
            return Err(McpManifestError::new("invalid mcp.json"));
        };
        return Ok(ManifestContext {
            root,
            key: Some(key),
            entries: inner,
        });
    }
    Ok(ManifestContext {
        root: root.clone(),
        key: None,
        entries: root,
    })
}

fn write_manifest(data_dir: &Path, root: Map<String, Value>) -> Result<(), McpManifestError> {
    let dir = if data_dir.is_absolute() {
        data_dir.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(data_dir)
    };
    let mut text = serde_json::to_string_pretty(&Value::Object(root)).map_err(|error| {
        McpManifestError::new(format!("mcp.json could not be written ({error})"))
    })?;
    text.push('\n');
    crate::atomic::write_atomic(&dir.join("mcp.json"), &text)
        .map_err(|error| McpManifestError::new(format!("mcp.json could not be written ({error})")))
}

fn entry_object(value: &Value, name: &str) -> Result<Map<String, Value>, McpManifestError> {
    match value {
        Value::String(text) => {
            if text.trim().is_empty() {
                return Err(McpManifestError::new(format!(
                    "invalid MCP server entry \"{name}\""
                )));
            }
            let mut map = Map::new();
            map.insert("url".to_owned(), Value::String(text.clone()));
            Ok(map)
        }
        Value::Object(map) => Ok(map.clone()),
        _ => Err(McpManifestError::new(format!(
            "invalid MCP server entry \"{name}\""
        ))),
    }
}

pub fn upsert_mcp_server(data_dir: &Path, raw: &Value) -> Result<(), McpManifestError> {
    let Value::Object(raw_map) = raw else {
        return Err(McpManifestError::new("MCP server has to be an object"));
    };
    let unknown: Vec<&str> = raw_map
        .keys()
        .filter(|key| !INPUT_KEYS.contains(&key.as_str()))
        .map(String::as_str)
        .collect();
    if !unknown.is_empty() {
        return Err(McpManifestError::new(format!(
            "unknown field {}",
            unknown.join(", ")
        )));
    }
    let name = parse_mcp_name(raw_map.get("name"))?;
    let has_url = raw_map.contains_key("url");
    let has_command = raw_map.contains_key("command");
    if has_url && has_command {
        return Err(McpManifestError::new(
            "provide either url or command, not both",
        ));
    }
    if !has_url && !has_command {
        return Err(McpManifestError::new("url or command is required"));
    }
    if has_url && raw_map.contains_key("args") {
        return Err(McpManifestError::new(
            "args is only valid for stdio servers",
        ));
    }
    let url = if has_url {
        Some(validate_url(raw_map.get("url"))?)
    } else {
        None
    };
    let command = if has_command {
        Some(validate_command(raw_map.get("command"))?)
    } else {
        None
    };
    let args = if has_command && raw_map.contains_key("args") {
        Some(validate_args(raw_map.get("args"))?)
    } else {
        None
    };
    let env = if raw_map.contains_key("env") {
        Some(validate_string_map(raw_map.get("env"), "env")?)
    } else {
        None
    };
    let headers = if raw_map.contains_key("headers") {
        Some(validate_string_map(raw_map.get("headers"), "headers")?)
    } else {
        None
    };

    let mut ctx = read_manifest(data_dir)?;
    let duplicate = ctx
        .entries
        .keys()
        .any(|key| key != &name && key.to_lowercase() == name.to_lowercase());
    if duplicate {
        return Err(McpManifestError::new("duplicate MCP server name"));
    }
    let mut entry = match ctx.entries.get(&name) {
        Some(value) => entry_object(value, &name)?,
        None => Map::new(),
    };
    if let Some(url) = url {
        entry.insert("url".to_owned(), Value::String(url));
        entry.remove("command");
        entry.remove("args");
    } else if let Some(command) = command {
        entry.insert("command".to_owned(), Value::String(command));
        entry.remove("url");
        match args {
            Some(list) if !list.is_empty() => {
                entry.insert(
                    "args".to_owned(),
                    Value::Array(list.into_iter().map(Value::String).collect()),
                );
            }
            _ => {
                entry.remove("args");
            }
        }
    }
    if let Some(env) = env {
        if env.is_empty() {
            entry.remove("env");
        } else {
            entry.insert(
                "env".to_owned(),
                Value::Object(
                    env.into_iter()
                        .map(|(k, v)| (k, Value::String(v)))
                        .collect(),
                ),
            );
        }
    }
    if let Some(headers) = headers {
        if headers.is_empty() {
            entry.remove("headers");
        } else {
            entry.insert(
                "headers".to_owned(),
                Value::Object(
                    headers
                        .into_iter()
                        .map(|(k, v)| (k, Value::String(v)))
                        .collect(),
                ),
            );
        }
    }
    ctx.entries.insert(name, Value::Object(entry));
    write_manifest(data_dir, ctx.into_root())
}

pub fn remove_mcp_server(
    data_dir: &Path,
    raw_name: Option<&Value>,
) -> Result<String, McpManifestError> {
    let name = parse_mcp_name(raw_name)?;
    let mut ctx = read_manifest(data_dir)?;
    if ctx.entries.remove(&name).is_none() {
        return Err(McpManifestError::not_found("MCP server not found"));
    }
    write_manifest(data_dir, ctx.into_root())?;
    Ok(name)
}

fn access_from_file(data_dir: &Path, name: &str) -> McpAccessView {
    match read_mcp_access(data_dir, name) {
        McpAccessLookup::Ok(data) => McpAccessView {
            read_only: data.read_only,
            ask: data.ask,
            tools: data
                .tools
                .into_iter()
                .map(|(tool, rule)| (tool, rule.as_str().to_owned()))
                .collect(),
        },
        _ => McpAccessView::default(),
    }
}

pub fn set_mcp_server_access(
    data_dir: &Path,
    raw_name: Option<&Value>,
    raw_access: &Value,
) -> Result<(), McpManifestError> {
    let name = parse_mcp_name(raw_name)?;
    let patch = parse_access_patch(raw_access)?;
    let mut ctx = read_manifest(data_dir)?;
    let Some(existing) = ctx.entries.get(&name).cloned() else {
        return Err(McpManifestError::not_found("MCP server not found"));
    };
    let mut entry = entry_object(&existing, &name)?;
    let current = access_from_file(data_dir, &name);
    let mut tools: Map<String, Value> = current
        .tools
        .into_iter()
        .map(|(tool, rule)| (tool, Value::String(rule)))
        .collect();
    if let Some(patch_tools) = patch.tools {
        for (tool, rule) in patch_tools {
            tools.insert(tool, Value::String(rule));
        }
    }
    let mut access = Map::new();
    access.insert(
        "readOnly".to_owned(),
        Value::Bool(patch.read_only.unwrap_or(current.read_only)),
    );
    access.insert(
        "ask".to_owned(),
        Value::Bool(patch.ask.unwrap_or(current.ask)),
    );
    access.insert("tools".to_owned(), Value::Object(tools));
    entry.insert("kouAccess".to_owned(), Value::Object(access));
    ctx.entries.insert(name, Value::Object(entry));
    write_manifest(data_dir, ctx.into_root())
}

/// Every configured server with secrets stripped: only booleans say whether env/headers exist.
pub fn list_mcp_servers(
    data_dir: &Path,
    raw_config: Option<&Value>,
    inventory: &[McpInventoryItem],
    env: &BTreeMap<String, String>,
) -> Vec<McpServerView> {
    let empty_env = BTreeMap::new();
    let config_only = mcp_server_configs(raw_config, &empty_env);
    let config_names: BTreeSet<String> = config_only.iter().map(|s| s.name.clone()).collect();
    let env_only = mcp_server_configs(None, env);
    let env_names: BTreeSet<String> = env_only.iter().map(|s| s.name.clone()).collect();
    let manifest_configs = mcp_file_configs(data_dir);
    let manifest_names: BTreeSet<String> =
        manifest_configs.iter().map(|s| s.name.clone()).collect();
    let merged: Vec<McpServerConfig> =
        merge_mcp_configs(&[mcp_server_configs(raw_config, env), manifest_configs]);
    let live: BTreeMap<&str, &McpInventoryItem> = inventory
        .iter()
        .map(|item| (item.name.as_str(), item))
        .collect();
    merged
        .into_iter()
        .map(|server| {
            let item = live.get(server.name.as_str());
            let source = if manifest_names.contains(&server.name) {
                McpServerSource::Manifest
            } else if config_names.contains(&server.name) {
                McpServerSource::Config
            } else if env_names.contains(&server.name) {
                McpServerSource::Env
            } else {
                McpServerSource::Config
            };
            let stdio = server.transport == McpTransport::Stdio;
            let http = server.transport == McpTransport::Http;
            McpServerView {
                name: server.name.clone(),
                transport: server.transport,
                url: if http { server.url.clone() } else { None },
                command: if stdio { server.command.clone() } else { None },
                args: if stdio { server.args.clone() } else { None },
                has_env: server.env.as_ref().is_some_and(|map| !map.is_empty()),
                has_headers: server.headers.as_ref().is_some_and(|map| !map.is_empty()),
                kou_access: access_from_file(data_dir, &server.name),
                source,
                active: item.is_some_and(|entry| entry.active),
                tools: item.map(|entry| entry.tools.clone()).unwrap_or_default(),
            }
        })
        .collect()
}

/// Writes the marker the live process watches to reconnect MCP servers.
pub fn mark_mcp_reload(data_dir: &Path) -> Result<PathBuf, McpManifestError> {
    fs::create_dir_all(data_dir).map_err(|error| {
        McpManifestError::new(format!("mcp.reload could not be written ({error})"))
    })?;
    let path = data_dir.join("mcp.reload");
    let stamp = format!("{}\n", chrono::Utc::now().to_rfc3339());
    fs::write(&path, stamp).map_err(|error| {
        McpManifestError::new(format!("mcp.reload could not be written ({error})"))
    })?;
    Ok(path)
}
