//! Session resolution shared by the chat, history and read-state routes.
use axum::http::StatusCode;
use axum::response::Response;
use kou_protocol::PushEvent;

use super::event_store::event_session_id;
use super::http;
use super::router::GatewayState;
use crate::session::{LEGACY_SESSION_ID, SessionError, SessionErrorCode};

/// Resolves a requested session id; omitted or blank means the default session.
pub fn resolve_session(state: &GatewayState, raw: Option<&str>) -> Result<String, Response> {
    let wanted = raw.map(str::trim).filter(|id| !id.is_empty());
    match &state.sessions {
        Some(store) => store.resolve_session_id(wanted).map_err(session_error),
        None => Ok(wanted.unwrap_or(LEGACY_SESSION_ID).to_owned()),
    }
}

pub fn default_session_id(state: &GatewayState) -> Result<String, Response> {
    match &state.sessions {
        Some(store) => store.default_session_id().map_err(session_error),
        None => Ok(LEGACY_SESSION_ID.to_owned()),
    }
}

fn session_error(error: SessionError) -> Response {
    match error {
        SessionError::Refused {
            code: SessionErrorCode::NotFound,
            ..
        } => http::error(StatusCode::NOT_FOUND, "not_found"),
        other => http::error(StatusCode::INTERNAL_SERVER_ERROR, other.to_string()),
    }
}

/// Events without a session id belong to the default session, as the legacy log stored them.
pub fn in_session(event: &PushEvent, session_id: &str, default_id: &str) -> bool {
    event_session_id(event).unwrap_or(default_id) == session_id
}
