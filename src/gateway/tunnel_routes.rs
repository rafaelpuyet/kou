//! Remote-access tunnel HTTP routes; runtime and persistence live in `tunnel_state`.
use std::sync::Arc;

pub use super::tunnel_state::{
    TunnelCancel, TunnelReady, TunnelRunner, forget_tunnel, install_tunnel_runner,
    remote_access_enabled, save_remote_access,
};
use super::tunnel_state::{
    announce_pairing, has_fixed_public_url, runtime_for, set_enabled, start_tunnel, status_for,
    stop_tunnel,
};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::TunnelPatch;

use super::http;
use super::router::{GatewayState, is_authorized};

pub async fn tunnel_get(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let runtime = runtime_for(&state);
    http::json(StatusCode::OK, status_for(&state, &runtime))
}

pub async fn tunnel_post(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let patch: TunnelPatch = match http::parse_body(&body, false) {
        Ok(patch) => patch,
        Err(response) => return response,
    };
    let runtime = runtime_for(&state);
    if has_fixed_public_url(&runtime) {
        return http::error(
            StatusCode::CONFLICT,
            "A fixed public URL is configured; the tunnel cannot be toggled.",
        );
    }
    if patch.enabled {
        if let Some(data_dir) = &state.data_dir
            && let Err(message) = save_remote_access(data_dir, true)
        {
            return http::error(StatusCode::INTERNAL_SERVER_ERROR, message);
        }
        set_enabled(&runtime, true);
        start_tunnel(&state, &runtime);
    } else {
        stop_tunnel(&runtime);
        if let Some(data_dir) = &state.data_dir
            && let Err(message) = save_remote_access(data_dir, false)
        {
            return http::error(StatusCode::INTERNAL_SERVER_ERROR, message);
        }
        announce_pairing(&state);
    }
    http::json(StatusCode::OK, status_for(&state, &runtime))
}

pub async fn tunnel_code(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    if body.len() > http::MAX_BODY {
        return http::error(StatusCode::PAYLOAD_TOO_LARGE, "the request is too large");
    }
    announce_pairing(&state);
    let runtime = runtime_for(&state);
    http::json(StatusCode::OK, status_for(&state, &runtime))
}
