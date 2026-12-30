//! Credential vault routes: PIN lifecycle, lock/unlock and credential summaries.
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::Response;
use serde_json::{Map, Value};

use super::http;
use super::router::{GatewayState, is_authorized};
use crate::vault::{
    Credential, VaultError, add_credential, auto_summary, change_pin, create_pin, get_credential,
    keep_icon, last_digits, lock_vault, normalize_card_input, normalize_changes,
    normalize_login_input, open_vault, remove_credential, require_vault_unlocked, set_auto,
    site_icon, take_pin_entry, unlock_vault, update_credential_with, vault_status,
};

fn vault_body(body: &[u8]) -> Result<Map<String, Value>, Response> {
    if body.len() > http::MAX_BODY {
        return Err(http::error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "the request is too large",
        ));
    }
    let text = std::str::from_utf8(body).map_err(|_| http::invalid_json())?;
    let value: Value = if text.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(text)
            .map_err(|_| http::error(StatusCode::BAD_REQUEST, "Invalid JSON"))?
    };
    match value {
        Value::Object(map) => Ok(map),
        _ => Err(http::error(
            StatusCode::BAD_REQUEST,
            "Expected a JSON object",
        )),
    }
}

fn vault_error(error: VaultError) -> Response {
    let status = StatusCode::from_u16(error.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut body = serde_json::Map::new();
    body.insert("error".to_owned(), Value::String(error.to_string()));
    body.insert("code".to_owned(), Value::String(error.code().to_owned()));
    if let Some(retry) = error.retry_after_seconds() {
        body.insert("retryAfterSeconds".to_owned(), Value::Number(retry.into()));
    }
    if let Some(until) = error.lockout_until() {
        body.insert("lockoutUntil".to_owned(), Value::Number(until.into()));
    }
    let mut response = http::json(status, Value::Object(body));
    if let Some(retry) = error.retry_after_seconds()
        && let Ok(value) = header::HeaderValue::from_str(&retry.to_string())
    {
        response.headers_mut().insert(header::RETRY_AFTER, value);
    }
    response
}

fn authorized_dir(
    state: &GatewayState,
    headers: &HeaderMap,
) -> Result<std::path::PathBuf, Response> {
    if !is_authorized(state, headers) {
        return Err(http::unauthorized());
    }
    state.data_dir.clone().ok_or_else(http::not_found)
}

fn pin_field<'a>(body: &'a Map<String, Value>, key: &str) -> &'a str {
    body.get(key).and_then(Value::as_str).unwrap_or("")
}

pub async fn status(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    match vault_status(&dir) {
        Ok(status) => http::json(StatusCode::OK, status),
        Err(error) => vault_error(error),
    }
}

pub async fn lock(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    _body: Bytes,
) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    lock_vault(&dir);
    match vault_status(&dir) {
        Ok(status) => http::json(StatusCode::OK, status),
        Err(error) => vault_error(error),
    }
}

pub async fn unlock(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    let map = match vault_body(&body) {
        Ok(map) => map,
        Err(response) => return response,
    };
    match unlock_vault(&dir, pin_field(&map, "pin")) {
        Ok(status) => http::json(StatusCode::OK, status),
        Err(error) => vault_error(error),
    }
}

pub async fn create_pin_route(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    let map = match vault_body(&body) {
        Ok(map) => map,
        Err(response) => return response,
    };
    match create_pin(&dir, pin_field(&map, "pin")) {
        Ok(status) => http::json(StatusCode::OK, status),
        Err(error) => vault_error(error),
    }
}

pub async fn change_pin_route(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    let map = match vault_body(&body) {
        Ok(map) => map,
        Err(response) => return response,
    };
    match change_pin(
        &dir,
        pin_field(&map, "currentPin"),
        pin_field(&map, "newPin"),
    ) {
        Ok(status) => http::json(StatusCode::OK, status),
        Err(error) => vault_error(error),
    }
}

pub async fn credentials_list(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    if let Err(error) = require_vault_unlocked(&dir) {
        return vault_error(error);
    }
    match open_vault(&dir) {
        Ok(credentials) => {
            let items: Vec<Value> = credentials
                .iter()
                .map(|credential| {
                    let mut item = Map::new();
                    item.insert("id".to_owned(), Value::String(credential.id().to_owned()));
                    let title = match credential {
                        Credential::Login { title, .. } | Credential::Card { title, .. } => title,
                    };
                    item.insert("title".to_owned(), Value::String(title.clone()));
                    item.insert(
                        "type".to_owned(),
                        Value::String(credential.kind().to_owned()),
                    );
                    match credential {
                        Credential::Login {
                            identifier, domain, ..
                        } => {
                            item.insert("identifier".to_owned(), Value::String(identifier.clone()));
                            item.insert("domain".to_owned(), Value::String(domain.clone()));
                        }
                        Credential::Card {
                            number,
                            month,
                            year,
                            ..
                        } => {
                            item.insert("last4".to_owned(), Value::String(last_digits(number)));
                            let month = month.parse::<u32>().unwrap_or(0);
                            let year = year.parse::<u32>().unwrap_or(0) % 100;
                            item.insert(
                                "expiry".to_owned(),
                                Value::String(format!("{month:02}/{year:02}")),
                            );
                        }
                    }
                    if let Some(auto) = credential.auto() {
                        item.insert("auto".to_owned(), auto_summary(auto));
                    }
                    Value::Object(item)
                })
                .collect();
            http::json(StatusCode::OK, serde_json::json!({ "credentials": items }))
        }
        Err(error) => vault_error(error),
    }
}

pub async fn credentials_update(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    let map = match vault_body(&body) {
        Ok(map) => map,
        Err(response) => return response,
    };
    let id = map
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if id.is_empty() {
        return vault_error(VaultError::InvalidField("id is required".to_owned()));
    }
    if let Err(error) = unlock_vault(&dir, pin_field(&map, "pin")) {
        return vault_error(error);
    }
    // This entry changed a saved item: it approves nothing else.
    take_pin_entry(&dir, 0);
    let changes: Map<String, Value> = map
        .iter()
        .filter(|(key, _)| key.as_str() != "id" && key.as_str() != "pin")
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    match update_credential_with(&dir, id, |saved| normalize_changes(saved, &changes)) {
        Ok(Some(_)) => http::json(StatusCode::OK, serde_json::json!({ "ok": true })),
        Ok(None) => vault_error(VaultError::NotFound),
        Err(error) => vault_error(error),
    }
}

pub async fn credentials_auto(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    let map = match vault_body(&body) {
        Ok(map) => map,
        Err(response) => return response,
    };
    let id = map.get("id").and_then(Value::as_str).unwrap_or("");
    let Some(auto) = map.get("auto") else {
        return vault_error(VaultError::InvalidField(
            "id and auto are required".to_owned(),
        ));
    };
    if id.is_empty() {
        return vault_error(VaultError::InvalidField(
            "id and auto are required".to_owned(),
        ));
    }
    let pin = map.get("pin").and_then(Value::as_str);
    match set_auto(&dir, id, auto, pin) {
        Ok(()) => http::json(StatusCode::OK, serde_json::json!({ "ok": true })),
        Err(error) => vault_error(error),
    }
}

pub async fn credentials_icon(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: axum::http::Uri,
) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    if let Err(error) = require_vault_unlocked(&dir) {
        return vault_error(error);
    }
    let id = super::router::query_pairs(&uri)
        .into_iter()
        .find_map(|(key, value)| (key == "id").then_some(value))
        .unwrap_or_default();
    let saved = match get_credential(&dir, &id) {
        Ok(saved) => saved,
        Err(error) => return vault_error(error),
    };
    let logo = match saved {
        Some(Credential::Login { domain, .. }) => site_icon(&dir, &domain).await,
        _ => None,
    };
    http::json(StatusCode::OK, serde_json::json!({ "logo": logo }))
}

pub async fn credentials_add(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    let map = match vault_body(&body) {
        Ok(map) => map,
        Err(response) => return response,
    };
    if let Err(error) = require_vault_unlocked(&dir) {
        return vault_error(error);
    }
    let kind = map.get("type").and_then(Value::as_str).unwrap_or("");
    let credential = match kind {
        "login" => normalize_login_input(&map),
        "card" => normalize_card_input(&map),
        _ => Err(VaultError::InvalidType),
    };
    let credential = match credential {
        Ok(credential) => credential,
        Err(error) => return vault_error(error),
    };
    match add_credential(&dir, credential) {
        Ok(summary) => http::json(StatusCode::OK, summary),
        Err(error) => vault_error(error),
    }
}

pub async fn credentials_remove(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let dir = match authorized_dir(&state, &headers) {
        Ok(dir) => dir,
        Err(response) => return response,
    };
    let map = match vault_body(&body) {
        Ok(map) => map,
        Err(response) => return response,
    };
    let id = map
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if id.is_empty() {
        return vault_error(VaultError::InvalidField("id is required".to_owned()));
    }
    if let Err(error) = require_vault_unlocked(&dir) {
        return vault_error(error);
    }
    let saved = match get_credential(&dir, id) {
        Ok(saved) => saved,
        Err(error) => return vault_error(error),
    };
    match remove_credential(&dir, id) {
        Ok(true) => {
            if let Some(Credential::Login { domain, .. }) = saved {
                keep_icon(&dir, &domain, None);
            }
            http::json(StatusCode::OK, serde_json::json!({ "ok": true }))
        }
        Ok(false) => http::error(StatusCode::NOT_FOUND, "credential not found"),
        Err(error) => vault_error(error),
    }
}
