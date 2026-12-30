//! Live permissions snapshot and patch persisted atomically into `kou.config.json`.
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use serde_json::{Map, Value, json};

use super::http;
use super::permissions_tools::{KNOWN_TOOLS, actions_for};
use super::router::{GatewayState, is_authorized};
use crate::atomic::write_atomic;
use crate::config::CONFIG_FILE;

fn config_path(state: &GatewayState) -> Option<std::path::PathBuf> {
    state.cwd.as_ref().map(|cwd| cwd.join(CONFIG_FILE))
}

fn read_config(path: &Path) -> Result<Map<String, Value>, String> {
    if !path.is_file() {
        return Ok(Map::new());
    }
    let raw = fs::read_to_string(path).map_err(|error| error.to_string())?;
    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|error| format!("{} is not valid JSON ({error})", path.display()))?;
    match parsed {
        Value::Object(map) => Ok(map),
        _ => Err(format!(
            "{} is not a valid configuration object",
            path.display()
        )),
    }
}

fn write_config(path: &Path, config: &Map<String, Value>) -> Result<(), String> {
    let mut text = serde_json::to_string_pretty(&Value::Object(config.clone()))
        .map_err(|error| error.to_string())?;
    text.push('\n');
    write_atomic(path, &text).map_err(|error| error.to_string())
}

fn describe_tool_rule(name: &str, rule: Option<&Value>) -> Value {
    let actions: Vec<&str> = actions_for(name);
    let Some(rule) = rule else {
        return json!({ "name": name, "actions": actions, "default": "auto", "rules": {} });
    };
    if let Some(text) = rule.as_str() {
        return json!({ "name": name, "actions": actions, "default": text, "rules": {} });
    }
    let Some(object) = rule.as_object() else {
        return json!({ "name": name, "actions": actions, "default": "auto", "rules": {} });
    };
    let mut rules = Map::new();
    for (key, value) in object {
        if key != "*" {
            rules.insert(key.clone(), value.clone());
        }
    }
    let mut default = object
        .get("*")
        .and_then(Value::as_str)
        .unwrap_or("auto")
        .to_owned();
    if actions.is_empty()
        && !object.contains_key("*")
        && object.len() == 1
        && let Some((only, value)) = object.iter().next()
    {
        default = value.as_str().unwrap_or("auto").to_owned();
        rules.remove(only);
    }
    json!({ "name": name, "actions": actions, "default": default, "rules": rules })
}

fn permissions_snapshot(config: &Map<String, Value>, state: &GatewayState) -> Value {
    let permissions = config.get("permissions").and_then(Value::as_object);
    let tool_rules = permissions
        .and_then(|map| map.get("tools"))
        .and_then(Value::as_object);
    let mut names: BTreeSet<String> = KNOWN_TOOLS.iter().map(|name| (*name).to_owned()).collect();
    if state
        .google
        .as_ref()
        .is_some_and(|google| google.available())
    {
        names.insert("calendar".to_owned());
        names.insert("gmail".to_owned());
    }
    if let Some(rules) = tool_rules {
        names.extend(rules.keys().cloned());
    }
    let tools: Vec<Value> = names
        .into_iter()
        .map(|name| describe_tool_rule(&name, tool_rules.and_then(|rules| rules.get(&name))))
        .collect();
    let exec = permissions
        .and_then(|map| map.get("exec"))
        .and_then(Value::as_object);
    let list = |key: &str| -> Vec<Value> {
        exec.and_then(|exec| exec.get(key))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    json!({
        "tools": tools,
        "exec": { "ask": list("ask"), "deny": list("deny") },
    })
}

pub async fn get(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(path) = config_path(&state) else {
        return http::unavailable(None);
    };
    match read_config(&path) {
        Ok(config) => http::json(StatusCode::OK, permissions_snapshot(&config, &state)),
        Err(message) => http::error(StatusCode::BAD_REQUEST, message),
    }
}

const UNSAFE: [&str; 3] = ["__proto__", "constructor", "prototype"];

fn parse_pattern_list(value: &Value, label: &str) -> Result<Vec<String>, String> {
    let Some(items) = value.as_array() else {
        return Err(format!("{label} must be an array of strings"));
    };
    let mut out = Vec::new();
    for item in items {
        let Some(text) = item.as_str() else {
            return Err(format!("{label} must be an array of strings"));
        };
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            out.push(trimmed.to_owned());
        }
    }
    Ok(out)
}

fn normalize_rule(value: &Value) -> Option<Value> {
    if let Some(text) = value.as_str() {
        return matches!(text, "ask" | "deny").then(|| Value::String(text.to_owned()));
    }
    let object = value.as_object()?;
    let mut entries = Map::new();
    for (key, raw) in object {
        if key.trim().is_empty() || UNSAFE.contains(&key.as_str()) {
            return None;
        }
        if !matches!(raw.as_str(), Some("auto") | Some("ask") | Some("deny")) {
            return None;
        }
        entries.insert(key.clone(), raw.clone());
    }
    let star = entries.get("*").cloned();
    let mut out = Map::new();
    if matches!(star.as_ref().and_then(Value::as_str), Some("ask" | "deny"))
        && let Some(star) = star
    {
        out.insert("*".to_owned(), star);
    }
    for (key, raw) in entries {
        if key == "*" {
            continue;
        }
        if raw.as_str() == Some("auto") && !out.contains_key("*") {
            continue;
        }
        out.insert(key, raw);
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

fn parse_tool_patch(tool: &str, value: &Value) -> Result<Option<Value>, String> {
    if value.is_null() {
        return Ok(None);
    }
    if matches!(value.as_str(), Some("ask") | Some("deny")) {
        return Ok(Some(value.clone()));
    }
    let Some(object) = value.as_object() else {
        return Err(format!(
            "permission rule for \"{tool}\" must be \"ask\", \"deny\", an action rule object or null"
        ));
    };
    for (key, rule) in object {
        if key.trim().is_empty() || UNSAFE.contains(&key.as_str()) {
            return Err(format!(
                "invalid action key in permission rule for \"{tool}\""
            ));
        }
        if !matches!(rule.as_str(), Some("auto") | Some("ask") | Some("deny")) {
            return Err(format!(
                "permission rule for \"{tool}.{key}\" must be \"auto\", \"ask\" or \"deny\""
            ));
        }
    }
    Ok(normalize_rule(value))
}

struct Patch {
    tools: Option<Vec<(String, Option<Value>)>>,
    exec_ask: Option<Vec<String>>,
    exec_deny: Option<Vec<String>>,
}

fn parse_patch(body: &Value) -> Result<Patch, String> {
    let Some(object) = body.as_object() else {
        return Err("Expected a JSON object".to_owned());
    };
    let mut patch = Patch {
        tools: None,
        exec_ask: None,
        exec_deny: None,
    };
    if let Some(tools) = object.get("tools") {
        let Some(tools) = tools.as_object() else {
            return Err("tools must be an object".to_owned());
        };
        let mut list = Vec::new();
        for (name, value) in tools {
            let tool = name.trim();
            if tool.is_empty() || UNSAFE.contains(&tool) {
                return Err("invalid tool name in tools".to_owned());
            }
            list.push((tool.to_owned(), parse_tool_patch(tool, value)?));
        }
        patch.tools = Some(list);
    }
    if let Some(exec) = object.get("exec") {
        let Some(exec) = exec.as_object() else {
            return Err("exec must be an object".to_owned());
        };
        if let Some(ask) = exec.get("ask") {
            patch.exec_ask = Some(parse_pattern_list(ask, "exec.ask")?);
        }
        if let Some(deny) = exec.get("deny") {
            patch.exec_deny = Some(parse_pattern_list(deny, "exec.deny")?);
        }
    }
    Ok(patch)
}

fn apply_patch(config: &mut Map<String, Value>, patch: Patch) {
    let mut permissions = config
        .get("permissions")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(tools) = patch.tools {
        let mut current = permissions
            .get("tools")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (name, rule) in tools {
            match rule {
                None => {
                    current.remove(&name);
                }
                Some(rule) => {
                    current.insert(name, rule);
                }
            }
        }
        if current.is_empty() {
            permissions.remove("tools");
        } else {
            permissions.insert("tools".to_owned(), Value::Object(current));
        }
    }
    let mut exec = permissions
        .get("exec")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(ask) = patch.exec_ask {
        exec.insert(
            "ask".to_owned(),
            Value::Array(ask.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(deny) = patch.exec_deny {
        exec.insert(
            "deny".to_owned(),
            Value::Array(deny.into_iter().map(Value::String).collect()),
        );
    }
    if !exec.is_empty() {
        permissions.insert("exec".to_owned(), Value::Object(exec));
    }
    if permissions.is_empty() {
        config.remove("permissions");
    } else {
        config.insert("permissions".to_owned(), Value::Object(permissions));
    }
}

pub async fn set(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(path) = config_path(&state) else {
        return http::unavailable(None);
    };
    if body.len() > http::MAX_BODY {
        return http::error(StatusCode::PAYLOAD_TOO_LARGE, "the request is too large");
    }
    let text = match std::str::from_utf8(&body) {
        Ok(text) => text,
        Err(_) => return http::error(StatusCode::BAD_REQUEST, "Invalid JSON"),
    };
    let body: Value = if text.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str(text) {
            Ok(value) => value,
            Err(_) => return http::error(StatusCode::BAD_REQUEST, "Invalid JSON"),
        }
    };
    let patch = match parse_patch(&body) {
        Ok(patch) => patch,
        Err(message) => return http::error(StatusCode::BAD_REQUEST, message),
    };
    let mut config = match read_config(&path) {
        Ok(config) => config,
        Err(message) => return http::error(StatusCode::BAD_REQUEST, message),
    };
    apply_patch(&mut config, patch);
    if let Err(message) = write_config(&path, &config) {
        return http::error(StatusCode::BAD_REQUEST, message);
    }
    if let Some(runner) = &state.turn_runner {
        runner.reload();
    }
    http::json(StatusCode::OK, permissions_snapshot(&config, &state))
}
