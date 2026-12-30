//! Shared read marks: `POST /sessions/read` and the mark a written message advances.
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::{ReadSessionRequest, ReadSessionResponse};

use serde_json::Value;

use super::devices::now_ms;
use super::event_store::EventStore;
use super::http;
use super::push::messages::{session_extra, spawn_notify};
use super::router::{GatewayState, is_authorized};
use super::scope::{default_session_id, resolve_session};
use crate::storage::StorageError;

/// How long a phone notification waits for a client already showing the chat to read it.
const READ_GRACE_MS: i64 = 800;

pub async fn mark_read(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request: ReadSessionRequest = match http::parse_body(&body, true) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let id = request.id.trim();
    if id.is_empty() || request.through < 0 {
        return http::invalid_request();
    }
    let session_id = match resolve_session(&state, Some(id)) {
        Ok(id) => id,
        Err(response) => return response,
    };
    let Some(events) = state.events.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "events unavailable");
    };
    let default_id = match default_session_id(&state) {
        Ok(id) => id,
        Err(response) => return response,
    };
    match mark_read_and_notify(&state, &events, &session_id, &default_id, request.through) {
        Ok(unread) => http::json(StatusCode::OK, ReadSessionResponse { unread }),
        Err(_) => http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal"),
    }
}

/// Writing in a chat means having read it once a client keeps a shared mark there.
pub fn read_by_writing(
    state: &GatewayState,
    events: &EventStore,
    session_id: &str,
    default_id: &str,
    event_id: i64,
) -> Result<(), StorageError> {
    if events.read_state(session_id, default_id)?.through.is_some() {
        mark_read_and_notify(state, events, session_id, default_id, event_id)?;
    }
    Ok(())
}

fn mark_read_and_notify(
    state: &GatewayState,
    events: &EventStore,
    session_id: &str,
    default_id: &str,
    through: i64,
) -> Result<i64, StorageError> {
    let before = events.read_state(session_id, default_id)?;
    let target = through.min(events.cursor()?);
    let seen = before.through.is_some() && before.oldest_id.is_none_or(|oldest| oldest > target);
    if seen {
        return Ok(before.unread);
    }
    let unread = events.mark_read(session_id, default_id, through)?;
    if let Some(oldest_at) = before.oldest_at
        && oldest_at <= now_ms() - READ_GRACE_MS
    {
        let mut extra = session_extra(session_id);
        extra.insert("through".to_owned(), Value::Number(target.into()));
        let event_id = events.cursor().unwrap_or(target);
        spawn_notify(
            state.push_runtime().notify(state),
            state,
            "Read".to_owned(),
            event_id,
            "read",
            extra,
        );
    }
    Ok(unread)
}
