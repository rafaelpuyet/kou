//! Memory model preparation route: triggers local embedding and reranker provisioning.
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::MemoryPrepareRequest;
use serde_json::json;

use super::http;
use super::live::services_for_state;
use super::router::{GatewayState, is_authorized};
use crate::memory::search::MemoryPrepareOptions;

pub async fn prepare(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = services_for_state(&state) else {
        return http::unavailable(Some("memory preparation"));
    };
    let request: MemoryPrepareRequest = match http::parse_body(&body, true) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let status = services.memory.prepare(MemoryPrepareOptions {
        embedder_model: request.embedder_model,
        reranker_model: request.reranker_model,
        reranker: request.reranker,
    });
    http::json(StatusCode::OK, json!({ "ok": true, "models": status }))
}
