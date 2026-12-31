//! Named chat sessions over HTTP: list, create, rename, point at a model profile and delete.
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::{
    AttachmentSummary, CreateSessionRequest, CreateSessionResponse, DeleteSessionRequest,
    DeleteSessionResponse, DeletedSession, DeletedSessionsResponse, LastMessage,
    PurgeSessionRequest, PurgeSessionResponse, PushEvent, RenameSessionRequest,
    RenameSessionResponse, RestoreSessionRequest, RestoreSessionResponse, SaidRole, SessionInfo,
    SessionsResponse, SetSessionProfileRequest, SetSessionProfileResponse,
};
use serde::de::DeserializeOwned;

use super::event_store::EventStore;
use super::http;
use super::router::{GatewayState, is_authorized};
use crate::config::model_profiles::{ModelProfile, ModelProfiles, find_model_profile_id};
use crate::session::{SessionError, SessionErrorCode};
use crate::trash;

fn parse<T: DeserializeOwned>(body: &[u8]) -> Result<T, Response> {
    let text = std::str::from_utf8(body).map_err(|_| http::invalid_json())?;
    let value = if text.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(text).map_err(|_| http::invalid_json())?
    };
    serde_json::from_value(value).map_err(|_| http::invalid_request())
}

/// The status and code body the clients already translate.
fn session_error(error: SessionError) -> Response {
    match error {
        SessionError::Refused { code, .. } => {
            let status = match code {
                SessionErrorCode::InvalidName => StatusCode::BAD_REQUEST,
                SessionErrorCode::DuplicateName | SessionErrorCode::LastSession => {
                    StatusCode::CONFLICT
                }
                SessionErrorCode::NotFound => StatusCode::NOT_FOUND,
            };
            http::error(status, code.as_str())
        }
        other => http::error(StatusCode::INTERNAL_SERVER_ERROR, other.to_string()),
    }
}

fn last_message_of(event: &PushEvent) -> Option<LastMessage> {
    let (kind, id, at, text, attachment) = match event {
        PushEvent::User(user) => {
            let attachment = user
                .attachments
                .as_ref()
                .and_then(|items| items.first())
                .or(user.attachment.as_ref());
            (SaidRole::User, user.id, user.at, &user.text, attachment)
        }
        PushEvent::Message(message) => {
            let attachment = message
                .attachments
                .as_ref()
                .and_then(|items| items.first())
                .or(message.attachment.as_ref());
            (
                SaidRole::Assistant,
                message.id,
                message.at,
                &message.text,
                attachment,
            )
        }
        _ => return None,
    };
    let trimmed = text.trim();
    let preview: String = trimmed.chars().take(200).collect();
    let at = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(at)
        .map(|instant| instant.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default();
    Some(LastMessage {
        id,
        role: kind,
        text: preview,
        at,
        attachment: attachment.map(|item| AttachmentSummary {
            mime: item.mime.clone(),
            name: item.name.clone(),
        }),
    })
}

fn with_activity(state: &GatewayState, sessions: Vec<SessionInfo>) -> Vec<SessionInfo> {
    let Some(events) = &state.events else {
        return sessions;
    };
    let default_id = super::scope::default_session_id(state)
        .unwrap_or_else(|_| crate::session::LEGACY_SESSION_ID.to_owned());
    sessions
        .into_iter()
        .map(|session| {
            let read = events.read_state(&session.id, &default_id).ok();
            let unread = read
                .as_ref()
                .and_then(|state| state.through.is_some().then_some(state.unread));
            let last_message = events
                .last_message(&session.id, &default_id)
                .ok()
                .flatten()
                .as_ref()
                .and_then(last_message_of);
            SessionInfo {
                unread,
                last_message,
                ..session
            }
        })
        .collect()
}

fn announce_change(state: &GatewayState) {
    let Some(events) = &state.events else {
        return;
    };
    let _ = events.append_new(kou_protocol::PushEvent::SessionsChanged(
        kou_protocol::SessionsChangedEvent {
            id: 0,
            at: chrono::Utc::now().timestamp_millis(),
            session_id: None,
        },
    ));
}

pub async fn list(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(store) = &state.sessions else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    };
    match store.list_sessions() {
        Ok(sessions) => http::json(
            StatusCode::OK,
            SessionsResponse {
                sessions: with_activity(&state, sessions),
            },
        ),
        Err(error) => session_error(error),
    }
}

pub async fn create(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(store) = &state.sessions else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    };
    let request = match parse::<CreateSessionRequest>(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    match store.create_session(&request.name) {
        Ok(session) => {
            announce_change(&state);
            http::json(StatusCode::CREATED, CreateSessionResponse { session })
        }
        Err(error) => session_error(error),
    }
}

pub async fn rename(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(store) = &state.sessions else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    };
    let request = match parse::<RenameSessionRequest>(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    match store.rename_session(&request.id, &request.name) {
        Ok(session) => {
            announce_change(&state);
            http::json(StatusCode::OK, RenameSessionResponse { session })
        }
        Err(error) => session_error(error),
    }
}

fn profile_map(state: &GatewayState) -> Option<ModelProfiles> {
    if let Some(cwd) = &state.cwd
        && let Ok(raw) = crate::config::read_config_file(&cwd.join(crate::config::CONFIG_FILE))
        && !raw.is_empty()
    {
        return Some(crate::config::parse_tolerant(&raw).model_profiles);
    }
    if state.model_profiles.is_empty() {
        return None;
    }
    Some(
        state
            .model_profiles
            .iter()
            .map(|id| {
                (
                    id.clone(),
                    ModelProfile {
                        name: id.clone(),
                        primary: crate::config::model_profiles::empty_target(),
                        fallback: None,
                    },
                )
            })
            .collect(),
    )
}

pub async fn set_profile(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(store) = &state.sessions else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    };
    let request = match parse::<SetSessionProfileRequest>(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    // An empty profile clears the assignment; any other value must exist in the live config.
    let wanted = request.profile.trim();
    let profile = if wanted.is_empty() {
        Some(String::new())
    } else {
        profile_map(&state).and_then(|profiles| find_model_profile_id(&profiles, wanted))
    };
    let Some(profile) = profile else {
        return http::error(StatusCode::BAD_REQUEST, "unknown_model_profile");
    };
    match store.set_session_profile(&request.id, &profile) {
        Ok(session) => {
            announce_change(&state);
            http::json(StatusCode::OK, SetSessionProfileResponse { session })
        }
        Err(error) => session_error(error),
    }
}

pub async fn delete(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(store) = &state.sessions else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    };
    let request = match parse::<DeleteSessionRequest>(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    if store.data_dir().is_none() {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    }
    if let Ok(Some(_)) = store.session(&request.id)
        && store
            .list_sessions()
            .map(|sessions| sessions.len() > 1)
            .unwrap_or(false)
    {
        state
            .push_runtime()
            .turns()
            .stop_session(&state, &request.id)
            .await;
    }
    let store = store.clone();
    let archived =
        match tokio::task::spawn_blocking(move || trash::delete_chat(&store, &request.id)).await {
            Ok(result) => result,
            Err(_) => return http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal"),
        };
    match archived {
        Ok((deleted, default_id)) => {
            announce_change(&state);
            http::json(
                StatusCode::OK,
                DeleteSessionResponse {
                    deleted,
                    default_id,
                },
            )
        }
        Err(error) => session_error(error),
    }
}

pub async fn deleted(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(store) = &state.sessions else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    };
    if store.data_dir().is_none() {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    }
    match trash::list_deleted_chats(store) {
        Ok(sessions) => http::json(
            StatusCode::OK,
            DeletedSessionsResponse {
                sessions: sessions
                    .into_iter()
                    .map(|chat| DeletedSession {
                        id: chat.id,
                        name: chat.name,
                        deleted_at: chat.deleted_at,
                        purge_at: chat.purge_at,
                    })
                    .collect(),
            },
        ),
        Err(error) => session_error(error),
    }
}

pub async fn restore(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(store) = &state.sessions else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    };
    if store.data_dir().is_none() {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    }
    let request = match parse::<RestoreSessionRequest>(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let profiles = profile_map(&state);
    match trash::restore_chat_with(store, &request.id, |profile| {
        profiles
            .as_ref()
            .is_none_or(|known| known.contains_key(profile))
    }) {
        Ok(session) => {
            announce_change(&state);
            http::json(StatusCode::OK, RestoreSessionResponse { session })
        }
        Err(error) => session_error(error),
    }
}

pub async fn purge(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(store) = &state.sessions else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    };
    if store.data_dir().is_none() {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    }
    let request = match parse::<PurgeSessionRequest>(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    match trash::purge_chat(store, &request.id) {
        Ok(()) => {
            announce_change(&state);
            http::json(StatusCode::OK, PurgeSessionResponse { purged: request.id })
        }
        Err(error) => session_error(error),
    }
}

/// Keeps the event store name in scope for callers that attach one to the state.
pub fn with_events(state: &GatewayState) -> Option<&Arc<EventStore>> {
    state.events.as_ref()
}
