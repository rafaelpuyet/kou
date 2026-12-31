//! Google integration routes: the public OAuth callback plus the authenticated status, auth
//! start and disconnect endpoints. The real routers live in `integrations::routes`; these
//! fallbacks keep the contract when the integration is not attached to the gateway.
use std::sync::Arc;

use crate::integrations::GoogleIntegrationStatus;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use super::http;
use super::router::{GatewayState, is_authorized};

fn unavailable_status() -> GoogleIntegrationStatus {
    GoogleIntegrationStatus {
        available: false,
        connected: false,
        email: String::new(),
        scopes: Vec::new(),
        redirect_uri: String::new(),
    }
}

fn unavailable_page() -> Response {
    let body = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Google integration</title></head><body><h1>Google integration</h1><p>Google integration is not available on this server.</p></body></html>";
    let mut response = (StatusCode::NOT_FOUND, body).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

pub async fn callback_unavailable() -> Response {
    unavailable_page()
}

pub async fn status_unavailable(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    http::json(StatusCode::OK, unavailable_status())
}

pub async fn auth_unavailable(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    http::error(
        StatusCode::CONFLICT,
        "Google integration is not configured. Set GOOGLE_CLIENT_ID on the server.",
    )
}

pub async fn disconnect_unavailable(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    http::json(StatusCode::OK, unavailable_status())
}

/// Bearer check placed in front of the integration's authenticated router.
pub async fn require_bearer(
    State(state): State<Arc<GatewayState>>,
    request: Request,
    next: Next,
) -> Response {
    if !is_authorized(&state, request.headers()) {
        return http::unauthorized();
    }
    next.run(request).await
}
