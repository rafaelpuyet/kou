//! Official client routes: `GET /clients`, `GET /clients/limits` and `PUT /clients/:id`.
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::OfficialClientPatch;
use serde_json::json;

use super::http;
use super::models_catalog::entry_is_installed;
use super::router::{GatewayState, is_authorized};
use crate::app::models::clients::{change, limits, list};
use crate::app::models::forget_provider_capabilities;

pub async fn clients_list(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(data_dir) = state.data_dir.as_deref() else {
        return http::json(StatusCode::OK, json!({ "clients": [] }));
    };
    http::json(StatusCode::OK, json!({ "clients": list(data_dir).await }))
}

pub async fn clients_limits(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(data_dir) = state.data_dir.as_deref() else {
        return http::json(StatusCode::OK, json!({ "clients": [] }));
    };
    http::json(StatusCode::OK, json!({ "clients": limits(data_dir).await }))
}

pub async fn clients_change(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(data_dir) = state.data_dir.as_deref() else {
        return http::unavailable(Some("clients"));
    };
    let patch: OfficialClientPatch = match http::parse_body(&body, false) {
        Ok(patch) => patch,
        Err(response) => return response,
    };
    let taken = |name: &str| entry_is_installed(&state, name);
    match change(data_dir, &id, patch, taken).await {
        None => http::json(StatusCode::NOT_FOUND, json!({ "error": "unknown client" })),
        Some(Err(error)) => http::json(StatusCode::BAD_REQUEST, json!({ "error": error.as_str() })),
        Some(Ok(client)) => {
            let _ = forget_provider_capabilities(data_dir, &id);
            super::models_live::forget_and_refresh(data_dir, &id);
            http::json(StatusCode::OK, client)
        }
    }
}
