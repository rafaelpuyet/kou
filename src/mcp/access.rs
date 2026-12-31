//! Local MCP access rules stored in `<dataDir>/mcp.json` under each server's `kouAccess`.
//! Read on every call so edits take effect immediately; missing files or entries keep the
//! default behavior, while corrupt or unreadable data fails closed.
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde_json::Value;

use crate::tools::{ActionRule, McpAccess};

const UNSAFE_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpToolRule {
    Ask,
    Deny,
}

impl McpToolRule {
    pub fn as_str(self) -> &'static str {
        match self {
            McpToolRule::Ask => "ask",
            McpToolRule::Deny => "deny",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct McpAccessData {
    pub read_only: bool,
    pub ask: bool,
    pub tools: BTreeMap<String, McpToolRule>,
}

impl McpAccessData {
    pub fn to_policy_access(&self) -> McpAccess {
        McpAccess {
            read_only: self.read_only,
            ask: self.ask,
            tools: self
                .tools
                .iter()
                .map(|(name, rule)| {
                    let action = match rule {
                        McpToolRule::Ask => ActionRule::Ask,
                        McpToolRule::Deny => ActionRule::Deny,
                    };
                    (name.clone(), action)
                })
                .collect(),
            invalid: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpAccessLookup {
    None,
    Invalid(String),
    Ok(McpAccessData),
}

fn invalid(reason: &str) -> McpAccessLookup {
    McpAccessLookup::Invalid(reason.to_owned())
}

pub fn read_mcp_access(data_dir: &Path, server: &str) -> McpAccessLookup {
    if server.trim().is_empty() || UNSAFE_KEYS.contains(&server) {
        return McpAccessLookup::None;
    }
    let raw = match fs::read_to_string(data_dir.join("mcp.json")) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return McpAccessLookup::None,
        Err(_) => return invalid("mcp.json could not be read"),
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return invalid("mcp.json is not valid JSON");
    };
    let Value::Object(root) = parsed else {
        return invalid("mcp.json is not a JSON object");
    };
    let servers = root.get("servers");
    let mcp_servers = root.get("mcpServers");
    if servers.is_some() && mcp_servers.is_some() {
        return invalid("ambiguous MCP configuration");
    }
    let inner = match (servers, mcp_servers) {
        (Some(value), _) if !value.is_null() => Some(value),
        (_, Some(value)) if !value.is_null() => Some(value),
        _ => None,
    };
    if let Some(value) = inner
        && !value.is_object()
    {
        return invalid("invalid MCP configuration");
    }
    let source = match inner.and_then(Value::as_object) {
        Some(map) => map,
        None => &root,
    };
    let Some(entry) = source.get(server) else {
        return McpAccessLookup::None;
    };
    if entry.is_string() {
        return McpAccessLookup::None;
    }
    let Value::Object(entry) = entry else {
        return McpAccessLookup::Invalid(format!("entry for server \"{server}\" is not an object"));
    };
    let Some(raw_access) = entry.get("kouAccess") else {
        return McpAccessLookup::None;
    };
    let Value::Object(access) = raw_access else {
        return McpAccessLookup::Invalid(format!(
            "kouAccess for server \"{server}\" is not an object"
        ));
    };
    if access
        .keys()
        .any(|key| !matches!(key.as_str(), "ask" | "readOnly" | "tools"))
    {
        return invalid("unknown MCP permission");
    }
    let read_only = match access.get("readOnly") {
        None => false,
        Some(value) => match value.as_bool() {
            Some(flag) => flag,
            None => {
                return McpAccessLookup::Invalid(format!(
                    "kouAccess.readOnly for server \"{server}\" is not a boolean"
                ));
            }
        },
    };
    let ask = match access.get("ask") {
        None => false,
        Some(value) => match value.as_bool() {
            Some(flag) => flag,
            None => {
                return McpAccessLookup::Invalid(format!(
                    "kouAccess.ask for server \"{server}\" is not a boolean"
                ));
            }
        },
    };
    let mut tools = BTreeMap::new();
    if let Some(raw_tools) = access.get("tools") {
        let Value::Object(map) = raw_tools else {
            return McpAccessLookup::Invalid(format!(
                "kouAccess.tools for server \"{server}\" is not an object"
            ));
        };
        for (key, value) in map {
            if UNSAFE_KEYS.contains(&key.as_str()) {
                return invalid("invalid MCP tool rule");
            }
            let rule = match value.as_str() {
                Some("ask") => McpToolRule::Ask,
                Some("deny") => McpToolRule::Deny,
                _ => {
                    return McpAccessLookup::Invalid(format!(
                        "kouAccess rule for tool \"{key}\" on server \"{server}\" is not ask or deny"
                    ));
                }
            };
            tools.insert(key.clone(), rule);
        }
    }
    McpAccessLookup::Ok(McpAccessData {
        read_only,
        ask,
        tools,
    })
}

/// The shape `crate::tools::policy::Policy` expects: an unreadable manifest blocks the server.
pub fn policy_access(data_dir: &Path, server: &str) -> McpAccess {
    match read_mcp_access(data_dir, server) {
        McpAccessLookup::None => McpAccess::default(),
        McpAccessLookup::Invalid(reason) => McpAccess {
            invalid: Some(reason),
            ..McpAccess::default()
        },
        McpAccessLookup::Ok(data) => data.to_policy_access(),
    }
}
