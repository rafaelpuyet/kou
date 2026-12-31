//! Route helpers and axum routers for the Google integration.
//!
//! Wiring pending in the gateway: mount `public_router` before device authentication so
//! `GET /integrations/google/callback` stays public, and `authed_router` behind the same bearer
//! check as the rest of the authenticated routes. The response helpers below can also be called
//! from the gateway handlers directly.
use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::{StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};

use crate::gateway::http;

use super::google::GoogleService;

pub fn parse_query(query: Option<&str>) -> Vec<(String, String)> {
    let Some(query) = query else {
        return Vec::new();
    };
    url::form_urlencoded::parse(query.as_bytes())
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect()
}

fn html_page(status: u16, body: String) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_REQUEST);
    let mut response = (status, body).into_response();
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

pub async fn callback_response(service: &GoogleService, query: &[(String, String)]) -> Response {
    let result = service.handle_callback(query).await;
    html_page(result.status, result.html)
}

pub fn status_response(service: &GoogleService) -> Response {
    http::json(StatusCode::OK, service.status())
}

pub fn auth_response(service: &GoogleService) -> Response {
    if !service.available() {
        return http::error(
            StatusCode::CONFLICT,
            "Google integration is not configured. Set GOOGLE_CLIENT_ID on the server.",
        );
    }
    match service.start_auth() {
        Ok(started) => http::json(StatusCode::OK, serde_json::json!({ "url": started.url })),
        Err(error) => http::error(StatusCode::CONFLICT, error.0),
    }
}

pub fn disconnect_response(service: &GoogleService) -> Response {
    match service.disconnect() {
        Ok(status) => http::json(StatusCode::OK, status),
        Err(error) => http::error(StatusCode::INTERNAL_SERVER_ERROR, error.0),
    }
}

async fn callback_handler(State(service): State<Arc<GoogleService>>, uri: Uri) -> Response {
    let query = parse_query(uri.query());
    callback_response(&service, &query).await
}

async fn status_handler(State(service): State<Arc<GoogleService>>) -> Response {
    status_response(&service)
}

async fn auth_handler(State(service): State<Arc<GoogleService>>) -> Response {
    auth_response(&service)
}

async fn disconnect_handler(State(service): State<Arc<GoogleService>>) -> Response {
    disconnect_response(&service)
}

/// The public callback, to be merged before the gateway's device authentication.
pub fn public_router(service: Arc<GoogleService>) -> Router {
    Router::new()
        .route("/integrations/google/callback", get(callback_handler))
        .with_state(service)
}

/// Status, authorization start and disconnect, to be merged behind device authentication.
pub fn authed_router(service: Arc<GoogleService>) -> Router {
    Router::new()
        .route("/integrations/google", get(status_handler))
        .route("/integrations/google/auth", post(auth_handler))
        .route("/integrations/google/disconnect", post(disconnect_handler))
        .with_state(service)
}
