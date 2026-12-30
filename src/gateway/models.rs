//! Model catalog and provider persistence: `GET /models`, `DELETE /providers` and
//! `/providers/custom-models` over `custom-models.json`.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use kou_protocol::CustomModelRequest;
use serde_json::{Map, Value};

use super::http;
use super::models_catalog::{catalog, entry_is_installed};
use super::router::{GatewayState, is_authorized, query_pairs};
use crate::app::models::accounts::{companion_provider, unlink_provider};
use crate::app::models::custom::{
    add_custom_model as store_add_custom_model, forget_custom_models,
    remove_custom_model as store_remove_custom_model,
};
use crate::atomic::write_atomic;
use crate::llm::catalog::is_keyed_provider;

fn providers_path(state: &GatewayState) -> Option<PathBuf> {
    state.cwd.as_ref().map(|cwd| cwd.join("providers.json"))
}

pub async fn models(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    http::json(StatusCode::OK, catalog(&state).await)
}

fn read_providers(path: &Path) -> Result<Map<String, Value>, Response> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(http::error(StatusCode::BAD_REQUEST, error.to_string())),
    };
    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    let parsed: Value = serde_json::from_str(&raw).map_err(|error| {
        http::error(
            StatusCode::BAD_REQUEST,
            format!("providers.json is not valid JSON ({error})"),
        )
    })?;
    match parsed {
        Value::Object(map) => Ok(map),
        _ => Err(http::error(
            StatusCode::BAD_REQUEST,
            "providers.json is not a valid configuration object",
        )),
    }
}

fn write_providers(path: &Path, map: &Map<String, Value>) -> Result<(), Response> {
    let mut text = serde_json::to_string_pretty(&Value::Object(map.clone()))
        .map_err(|error| http::error(StatusCode::BAD_REQUEST, error.to_string()))?;
    text.push('\n');
    write_atomic(path, &text)
        .map_err(|error| http::error(StatusCode::BAD_REQUEST, error.to_string()))
}

pub async fn delete_provider(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(path) = providers_path(&state) else {
        return http::error(StatusCode::NOT_FOUND, "not available on this instance");
    };
    let text = match std::str::from_utf8(&body) {
        Ok(text) => text,
        Err(_) => return http::error(StatusCode::BAD_REQUEST, "Invalid JSON"),
    };
    let name = if text.trim().is_empty() {
        query_pairs(&uri)
            .into_iter()
            .find_map(|(key, value)| (key == "name").then_some(value.trim().to_owned()))
            .unwrap_or_default()
    } else {
        let value: Value = match serde_json::from_str(text) {
            Ok(value) => value,
            Err(_) => return http::error(StatusCode::BAD_REQUEST, "Invalid JSON"),
        };
        value
            .as_object()
            .and_then(|object| object.get("name"))
            .and_then(Value::as_str)
            .map(|name| name.trim().to_owned())
            .unwrap_or_default()
    };
    if name.is_empty() {
        return http::error(StatusCode::BAD_REQUEST, "missing provider name");
    }
    if let Some(client) = crate::llm::native::official_client(&name)
        && !entry_is_installed(&state, &name)
    {
        if let Some(data_dir) = state.data_dir.as_deref() {
            crate::llm::native::access::save_client_settings(data_dir, client.id(), false);
            forget_custom_models(data_dir, &name);
            super::models_live::forget_and_refresh(data_dir, &name);
        }
        crate::llm::credentials::forget_provider(&name);
        return http::json(StatusCode::OK, serde_json::json!({ "ok": true }));
    }
    if is_keyed_provider(&name) {
        return http::error(
            StatusCode::BAD_REQUEST,
            "this provider is managed on the server's computer",
        );
    }
    let mut providers = match read_providers(&path) {
        Ok(map) => map,
        Err(response) => return response,
    };
    let removed: Vec<String> = std::iter::once(name.clone())
        .chain(companion_provider(&name))
        .collect();
    for provider in &removed {
        providers.remove(provider);
    }
    if let Err(response) = write_providers(&path, &providers) {
        return response;
    }
    for provider in &removed {
        let Some(data_dir) = state.data_dir.as_deref() else {
            crate::llm::credentials::forget_provider(provider);
            continue;
        };
        unlink_provider(provider, data_dir);
        forget_custom_models(data_dir, provider);
        super::models_live::forget_and_refresh(data_dir, provider);
    }
    http::json(StatusCode::OK, serde_json::json!({ "ok": true }))
}

async fn custom_model(
    state: Arc<GatewayState>,
    headers: HeaderMap,
    body: Bytes,
    add: bool,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request: CustomModelRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    if !request.is_valid() {
        return http::error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let Some(data_dir) = state.data_dir.as_deref() else {
        return http::unavailable(None);
    };
    let provider = request.provider.trim();
    let model = request.model.trim();
    let active = crate::llm::native::official_client(provider).is_some_and(|client| {
        crate::llm::native::access::client_disabled(client.as_ref()).is_none()
            && !entry_is_installed(&state, provider)
    });
    if !entry_is_installed(&state, provider) && !active {
        return http::error(StatusCode::BAD_REQUEST, "unknown provider");
    }
    if add {
        store_add_custom_model(data_dir, provider, model);
    } else {
        store_remove_custom_model(data_dir, provider, model);
    }
    http::json(StatusCode::OK, serde_json::json!({ "ok": true }))
}

pub async fn add_custom_model(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    custom_model(state, headers, body, true).await
}

pub async fn remove_custom_model(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    custom_model(state, headers, body, false).await
}
