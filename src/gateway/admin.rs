//! MCP manifest administration and the local usage summary, both behind device auth.
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use kou_protocol::McpAccessRequest;
use serde_json::Value;

use super::http;
use super::mcp_live;
use super::router::{GatewayState, is_authorized, query_pairs};
use crate::config::{CONFIG_FILE, read_config_file};
use crate::mcp::{
    McpManifestError, list_mcp_servers, mark_mcp_reload, remove_mcp_server, set_mcp_server_access,
    upsert_mcp_server,
};
use crate::usage::{SummaryOptions, summarize_usage};

fn data_dir(state: &GatewayState) -> Option<&Path> {
    state.data_dir.as_deref()
}

fn manifest_error(error: McpManifestError) -> Response {
    let status = StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_REQUEST);
    http::error(status, error.message)
}

fn raw_config(state: &GatewayState) -> Option<Value> {
    let cwd = state.cwd.as_ref()?;
    let raw = read_config_file(&cwd.join(CONFIG_FILE)).ok()?;
    Some(Value::Object(raw))
}

fn env_map() -> BTreeMap<String, String> {
    std::env::vars().collect()
}

async fn list_servers(state: &GatewayState, data_dir: &Path) -> Response {
    let raw = raw_config(state);
    let env = env_map();
    let inventory = mcp_live::inventory(data_dir).await;
    let servers = list_mcp_servers(data_dir, raw.as_ref(), &inventory, &env);
    http::json(StatusCode::OK, serde_json::json!({ "servers": servers }))
}

async fn refresh_live(state: &GatewayState, data_dir: &Path) {
    let raw = raw_config(state);
    mcp_live::reload_live(data_dir, state.cwd.as_deref(), raw.as_ref()).await;
}

pub async fn mcp_list(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(dir) = data_dir(&state) else {
        return http::unavailable(Some("MCP"));
    };
    list_servers(&state, dir).await
}

pub async fn inventory(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(dir) = data_dir(&state) else {
        return http::not_found();
    };
    let mcp = mcp_live::inventory(dir).await;
    let loading = mcp_live::is_loading(dir);
    http::json(
        StatusCode::OK,
        serde_json::json!({ "plugins": [], "mcp": mcp, "loading": loading }),
    )
}

fn parse_json_value(body: &[u8], empty_is_object: bool) -> Result<Value, Response> {
    let text = std::str::from_utf8(body).map_err(|_| http::invalid_json())?;
    if text.trim().is_empty() {
        if empty_is_object {
            return Ok(serde_json::json!({}));
        }
        return Err(http::invalid_json());
    }
    serde_json::from_str(text).map_err(|_| http::invalid_json())
}

pub async fn mcp_add(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(dir) = data_dir(&state) else {
        return http::unavailable(Some("MCP"));
    };
    let value = match parse_json_value(&body, true) {
        Ok(value) => value,
        Err(response) => return response,
    };
    if let Err(error) = upsert_mcp_server(dir, &value) {
        return manifest_error(error);
    }
    let _ = mark_mcp_reload(dir);
    refresh_live(&state, dir).await;
    http::json(StatusCode::OK, serde_json::json!({ "ok": true }))
}

pub async fn mcp_remove(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(dir) = data_dir(&state) else {
        return http::unavailable(Some("MCP"));
    };
    let value = match parse_json_value(&body, true) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let from_body = value
        .as_object()
        .and_then(|object| object.get("name"))
        .cloned();
    let name = match from_body {
        Some(name) => Some(name),
        None => query_pairs(&uri)
            .into_iter()
            .find_map(|(key, value)| (key == "name").then_some(Value::String(value))),
    };
    if let Err(error) = remove_mcp_server(dir, name.as_ref()) {
        return manifest_error(error);
    }
    let _ = mark_mcp_reload(dir);
    refresh_live(&state, dir).await;
    http::json(StatusCode::OK, serde_json::json!({ "ok": true }))
}

pub async fn mcp_access(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(dir) = data_dir(&state) else {
        return http::unavailable(Some("MCP"));
    };
    let request = match parse_json_value(&body, true) {
        Ok(value) => match serde_json::from_value::<McpAccessRequest>(value) {
            Ok(request) => request,
            Err(_) => return http::invalid_request(),
        },
        Err(response) => return response,
    };
    let name = Value::String(request.name);
    if let Err(error) = set_mcp_server_access(dir, Some(&name), &request.kou_access) {
        return manifest_error(error);
    }
    let _ = mark_mcp_reload(dir);
    refresh_live(&state, dir).await;
    http::json(StatusCode::OK, serde_json::json!({ "ok": true }))
}

pub async fn mcp_reload(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(dir) = data_dir(&state) else {
        return http::unavailable(Some("MCP"));
    };
    if let Err(error) = mark_mcp_reload(dir) {
        return manifest_error(error);
    }
    refresh_live(&state, dir).await;
    list_servers(&state, dir).await
}

pub async fn usage(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(dir) = data_dir(&state) else {
        return http::unavailable(None);
    };
    let raw = query_pairs(&uri)
        .into_iter()
        .find_map(|(key, value)| (key == "days").then_some(value))
        .unwrap_or_default();
    let raw = raw.trim();
    let days = if raw.is_empty() {
        0
    } else {
        if !raw.chars().all(|c| c.is_ascii_digit()) {
            return http::error(StatusCode::BAD_REQUEST, "days must be 7, 30 or 0");
        }
        let parsed = raw.parse::<u32>().unwrap_or(u32::MAX);
        if ![0, 7, 30].contains(&parsed) {
            return http::error(StatusCode::BAD_REQUEST, "days must be 7, 30 or 0");
        }
        parsed
    };
    let session_names = state
        .sessions
        .as_ref()
        .and_then(|store| store.list_sessions().ok())
        .map(|sessions| {
            sessions
                .into_iter()
                .map(|session| (session.id, session.name))
                .collect()
        })
        .unwrap_or_default();
    let summary = summarize_usage(
        dir,
        days,
        &SummaryOptions {
            session_names,
            ..SummaryOptions::default()
        },
    );
    http::json(StatusCode::OK, summary)
}
