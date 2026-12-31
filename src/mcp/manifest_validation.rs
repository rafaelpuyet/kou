//! Validation for manifest edits: server names, URLs, commands, arguments, string maps and
//! access patches. Errors carry the HTTP status the admin endpoint replies with.
use std::collections::BTreeMap;
use std::fmt;

use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpManifestError {
    pub message: String,
    pub status: u16,
}

impl McpManifestError {
    pub fn new(message: impl Into<String>) -> Self {
        McpManifestError {
            message: message.into(),
            status: 400,
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        McpManifestError {
            message: message.into(),
            status: 404,
        }
    }
}

impl fmt::Display for McpManifestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for McpManifestError {}

pub const DANGEROUS_KEYS: [&str; 3] = ["__proto__", "prototype", "constructor"];
pub const INPUT_KEYS: [&str; 6] = ["name", "url", "command", "args", "env", "headers"];
const ACCESS_KEYS: [&str; 3] = ["readOnly", "ask", "tools"];
const RESERVED_NAMES: [&str; 3] = ["servers", "mcpservers", "mcp"];
const OBJECT_PROTOTYPE_KEYS: [&str; 12] = [
    "__definegetter__",
    "__definesetter__",
    "__lookupgetter__",
    "__lookupsetter__",
    "constructor",
    "hasownproperty",
    "isprototypeof",
    "propertyisenumerable",
    "tolocalestring",
    "tostring",
    "valueof",
    "__proto__",
];
const MAX_URL: usize = 2048;
const MAX_ARGS: usize = 256;
const MAX_ARG_LENGTH: usize = 4096;

fn is_bad_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{061c}'
                | '\u{200b}'..='\u{200f}'
                | '\u{2028}'..='\u{202e}'
                | '\u{2066}'..='\u{2069}'
        )
}

fn has_bad_chars(text: &str) -> bool {
    text.chars().any(is_bad_char)
}

pub fn is_dangerous_key(key: &str) -> bool {
    if key.is_empty() {
        return true;
    }
    let lower = key.to_lowercase();
    DANGEROUS_KEYS.contains(&key)
        || DANGEROUS_KEYS.contains(&lower.as_str())
        || OBJECT_PROTOTYPE_KEYS.contains(&lower.as_str())
}

fn is_valid_name(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    let first = bytes[0];
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub fn parse_mcp_name(raw: Option<&Value>) -> Result<String, McpManifestError> {
    let Some(text) = raw.and_then(Value::as_str) else {
        return Err(McpManifestError::new("name is required"));
    };
    if text.is_empty() {
        return Err(McpManifestError::new("name is required"));
    }
    if !is_valid_name(text)
        || is_dangerous_key(text)
        || RESERVED_NAMES.contains(&text.to_lowercase().as_str())
    {
        return Err(McpManifestError::new("invalid MCP server name"));
    }
    Ok(text.to_owned())
}

pub fn validate_url(raw: Option<&Value>) -> Result<String, McpManifestError> {
    let Some(text) = raw.and_then(Value::as_str) else {
        return Err(McpManifestError::new("url has to be text"));
    };
    let url = text.trim();
    if url.is_empty()
        || url.chars().count() > MAX_URL
        || has_bad_chars(url)
        || url.chars().any(char::is_whitespace)
        || url.chars().any(|c| matches!(c, '?' | '#' | '\\'))
    {
        return Err(McpManifestError::new("invalid MCP server URL"));
    }
    let Ok(parsed) = url::Url::parse(url) else {
        return Err(McpManifestError::new("invalid MCP server URL"));
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(McpManifestError::new("invalid MCP server URL"));
    }
    let host = parsed.host_str().unwrap_or("");
    if host.is_empty() {
        return Err(McpManifestError::new("invalid MCP server URL"));
    }
    let loopback = matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]");
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && loopback) {
        return Err(McpManifestError::new(
            "MCP server URL has to use https (http is only allowed for localhost)",
        ));
    }
    Ok(url.to_owned())
}

pub fn validate_command(raw: Option<&Value>) -> Result<String, McpManifestError> {
    let Some(text) = raw.and_then(Value::as_str) else {
        return Err(McpManifestError::new("command has to be text"));
    };
    let command = text.trim();
    if command.is_empty() || command.chars().count() > MAX_ARG_LENGTH || has_bad_chars(command) {
        return Err(McpManifestError::new("invalid MCP server command"));
    }
    Ok(command.to_owned())
}

pub fn validate_args(raw: Option<&Value>) -> Result<Vec<String>, McpManifestError> {
    let Some(Value::Array(items)) = raw else {
        return Err(McpManifestError::new("args has to be an array of text"));
    };
    if items.len() > MAX_ARGS {
        return Err(McpManifestError::new("too many MCP server arguments"));
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(text) = item.as_str() else {
            return Err(McpManifestError::new("invalid MCP server argument"));
        };
        if text.chars().count() > MAX_ARG_LENGTH || has_bad_chars(text) {
            return Err(McpManifestError::new("invalid MCP server argument"));
        }
        out.push(text.to_owned());
    }
    Ok(out)
}

pub fn validate_string_map(
    raw: Option<&Value>,
    field: &str,
) -> Result<BTreeMap<String, String>, McpManifestError> {
    let Some(Value::Object(map)) = raw else {
        return Err(McpManifestError::new(format!(
            "{field} has to be an object of text values"
        )));
    };
    let mut out = BTreeMap::new();
    for (key, value) in map {
        if key.trim().is_empty() || key.contains('=') || has_bad_chars(key) || is_dangerous_key(key)
        {
            return Err(McpManifestError::new(format!("invalid {field} entry")));
        }
        let Some(text) = value.as_str() else {
            return Err(McpManifestError::new(format!(
                "{field} has to be an object of text values"
            )));
        };
        if has_bad_chars(text) {
            return Err(McpManifestError::new(format!(
                "{field} has to be an object of text values"
            )));
        }
        out.insert(key.clone(), text.to_owned());
    }
    Ok(out)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AccessPatch {
    pub read_only: Option<bool>,
    pub ask: Option<bool>,
    pub tools: Option<BTreeMap<String, String>>,
}

fn valid_tool_name(name: &str) -> bool {
    let count = name.chars().count();
    if count == 0 || count > 255 || has_bad_chars(name) || is_dangerous_key(name) {
        return false;
    }
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    let last = name.chars().next_back().unwrap_or(first);
    !first.is_whitespace() && !last.is_whitespace()
}

pub fn parse_access_patch(raw: &Value) -> Result<AccessPatch, McpManifestError> {
    let Value::Object(map) = raw else {
        return Err(McpManifestError::new("kouAccess has to be an object"));
    };
    let unknown: Vec<&str> = map
        .keys()
        .filter(|key| !ACCESS_KEYS.contains(&key.as_str()))
        .map(String::as_str)
        .collect();
    if !unknown.is_empty() {
        return Err(McpManifestError::new(format!(
            "kouAccess: unknown field {}",
            unknown.join(", ")
        )));
    }
    let mut patch = AccessPatch::default();
    if let Some(value) = map.get("readOnly") {
        let Some(flag) = value.as_bool() else {
            return Err(McpManifestError::new(
                "kouAccess.readOnly has to be a boolean",
            ));
        };
        patch.read_only = Some(flag);
    }
    if let Some(value) = map.get("ask") {
        let Some(flag) = value.as_bool() else {
            return Err(McpManifestError::new("kouAccess.ask has to be a boolean"));
        };
        patch.ask = Some(flag);
    }
    if let Some(raw_tools) = map.get("tools") {
        let Value::Object(tools_map) = raw_tools else {
            return Err(McpManifestError::new("kouAccess.tools has to be an object"));
        };
        let mut tools = BTreeMap::new();
        for (name, rule) in tools_map {
            if !valid_tool_name(name) {
                return Err(McpManifestError::new("invalid MCP tool name"));
            }
            let Some(rule) = rule.as_str() else {
                return Err(McpManifestError::new(format!(
                    "kouAccess rule for tool \"{name}\" has to be ask or deny"
                )));
            };
            if !matches!(rule, "ask" | "deny") {
                return Err(McpManifestError::new(format!(
                    "kouAccess rule for tool \"{name}\" has to be ask or deny"
                )));
            }
            tools.insert(name.clone(), rule.to_owned());
        }
        patch.tools = Some(tools);
    }
    Ok(patch)
}
