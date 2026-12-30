//! Event construction helpers for messages, notices, progress, errors and session changes.
use std::sync::Arc;

use kou_protocol::{
    Attachment, ErrorEvent, NoticeCode, NoticeEvent, ProgressEvent, ProgressOutcome, PushEvent,
    SessionsChangedEvent, TextParam, TextParams, ViewEvent, ViewFormat,
};
use serde_json::{Map, Value};

use super::notify::NotifyService;
use super::turn_error::classify_turn_error_text;
use crate::gateway::devices::now_ms;
use crate::gateway::event_store::EventStore;
use crate::gateway::router::GatewayState;
use crate::gateway::scope::default_session_id;
use crate::session::LEGACY_SESSION_ID;

/// The session an internal operation belongs to; blank means the default session.
pub fn session_of(state: &GatewayState, id: Option<&str>) -> String {
    let wanted = id.map(str::trim).filter(|value| !value.is_empty());
    match &state.sessions {
        Some(store) => store
            .resolve_session_id(wanted)
            .unwrap_or_else(|_| wanted.unwrap_or(LEGACY_SESSION_ID).to_owned()),
        None => wanted.unwrap_or(LEGACY_SESSION_ID).to_owned(),
    }
}

pub fn default_session(state: &GatewayState) -> String {
    default_session_id(state).unwrap_or_else(|_| LEGACY_SESSION_ID.to_owned())
}

pub fn session_name(state: &GatewayState, session_id: &str) -> Option<String> {
    state
        .sessions
        .as_ref()
        .and_then(|store| store.session(session_id).ok().flatten())
        .map(|session| session.name)
}

pub fn extra_map(entries: impl IntoIterator<Item = (String, Value)>) -> Map<String, Value> {
    entries.into_iter().collect()
}

pub fn session_extra(session_id: &str) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("sessionId".to_owned(), Value::String(session_id.to_owned()));
    map
}

/// Fires a notification in the background; relay failures never touch the request.
pub fn spawn_notify(
    notify: Option<Arc<NotifyService>>,
    state: &GatewayState,
    text: String,
    event_id: i64,
    kind: &'static str,
    extra: Map<String, Value>,
) {
    let Some(notify) = notify else {
        return;
    };
    let session_name = extra
        .get("sessionId")
        .and_then(Value::as_str)
        .and_then(|session| session_name(state, session));
    drop(tokio::spawn(async move {
        notify
            .notify(&text, event_id, kind, &extra, session_name.as_deref())
            .await;
    }));
}

/// Notifies unless any device reads the event before the grace period ends.
pub fn notify_unread(
    state: &GatewayState,
    notify: Option<Arc<NotifyService>>,
    event: &PushEvent,
    text: String,
    kind: &'static str,
    session_id: &str,
    extra: Map<String, Value>,
) {
    let Some(notify) = notify else {
        return;
    };
    let Some(events) = state.events.clone() else {
        return;
    };
    let default_id = default_session(state);
    let event_id = event.id();
    let session = session_id.to_owned();
    let session_name = session_name(state, session_id);
    drop(tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        if let Ok(read) = events.read_state(&session, &default_id)
            && read.through.unwrap_or(0) >= event_id
        {
            return;
        }
        notify
            .notify(&text, event_id, kind, &extra, session_name.as_deref())
            .await;
    }));
}

pub fn sessions_changed(events: &EventStore) -> Result<i64, crate::storage::StorageError> {
    events.append_new(PushEvent::SessionsChanged(SessionsChangedEvent {
        id: 0,
        at: now_ms(),
        session_id: None,
    }))
}

pub fn notice_event(
    events: &EventStore,
    session_id: &str,
    text: impl Into<String>,
    code: NoticeCode,
    params: Option<TextParams>,
) -> Result<i64, crate::storage::StorageError> {
    events.append_new(PushEvent::Notice(NoticeEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(session_id.to_owned()),
        text: text.into(),
        code: Some(code),
        params,
    }))
}

pub fn progress_event(
    events: &EventStore,
    session_id: &str,
    tool: &str,
    detail: &str,
    outcome: Option<ProgressOutcome>,
) -> Result<i64, crate::storage::StorageError> {
    events.append_new(PushEvent::Progress(ProgressEvent {
        id: 0,
        outcome,
        at: now_ms(),
        session_id: Some(session_id.to_owned()),
        call_id: None,
        tool: tool.to_owned(),
        detail: detail.to_owned(),
    }))
}

/// Stores a widget view and wakes phones unless a client already read it.
pub fn show_view_event(
    state: &GatewayState,
    events: &EventStore,
    notify: Option<Arc<NotifyService>>,
    session_id: Option<&str>,
    title: String,
    code: String,
    format: ViewFormat,
) -> Result<i64, crate::storage::StorageError> {
    let session = session_of(state, session_id);
    let event = ViewEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(session.clone()),
        call_id: None,
        view_id: crate::subagents::sessions::random_uuid(),
        title,
        code,
        format,
    };
    let id = events.append_new(PushEvent::View(event.clone()))?;
    let mut stored = event;
    stored.id = id;
    let body = stored.title.trim();
    let body = if body.is_empty() {
        "View".to_owned()
    } else {
        body.to_owned()
    };
    notify_unread(
        state,
        notify,
        &PushEvent::View(stored),
        body,
        "view",
        &session,
        session_extra(&session),
    );
    Ok(id)
}

/// Turns a failure text into the structured error the phone draws as an actionable card.
pub fn turn_error_event(message: &str, user_message_id: Option<i64>) -> ErrorEvent {
    let error = classify_turn_error_text(message);
    ErrorEvent {
        id: 0,
        at: now_ms(),
        session_id: None,
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        profile_failure: error.profile_failure.then_some(true),
        actions: error.actions,
        user_message_id,
    }
}

pub fn error_event(
    events: &EventStore,
    session_id: &str,
    message: &str,
    user_message_id: Option<i64>,
) -> Result<i64, crate::storage::StorageError> {
    let mut event = turn_error_event(message, user_message_id);
    event.session_id = Some(session_id.to_owned());
    events.append_new(PushEvent::Error(event))
}

pub fn text_param(value: impl Into<String>) -> TextParam {
    TextParam::Text(value.into())
}

pub fn parse_attachment_expectation(mime: &str) -> bool {
    mime.to_ascii_lowercase().starts_with("audio/")
}

/// Restores the person-facing text and attachments of a user event, as the phone sees them.
pub fn restore_user_attachments(
    text: &str,
    explicit: Option<&Vec<Attachment>>,
    existing: Option<&Attachment>,
) -> Option<(String, Option<Attachment>, Option<Vec<Attachment>>)> {
    let parsed = crate::session::read_user_attachments(text)?;
    let list: Vec<Attachment> = match explicit {
        Some(list) => list.clone(),
        None => parsed
            .attachments
            .into_iter()
            .map(|item| Attachment {
                path: item.path,
                mime: item.mime,
                name: item.name,
                bytes: None,
            })
            .collect(),
    };
    let attachment = if list.len() == 1 {
        existing.cloned().or_else(|| list.first().cloned())
    } else {
        existing.cloned()
    };
    Some((parsed.text, attachment, Some(list)))
}

/// Restored history fields of a stored user event, unchanged when it has no attachment marker.
pub fn restored_user_fields(
    text: &str,
    explicit: Option<&Vec<Attachment>>,
    existing: Option<&Attachment>,
) -> (String, Option<Attachment>, Option<Vec<Attachment>>) {
    restore_user_attachments(text, explicit, existing)
        .unwrap_or_else(|| (text.to_owned(), existing.cloned(), explicit.cloned()))
}

/// Restores the person-facing text and audio/file attachment from a message marker.
pub fn restore_user_text(text: &str) -> (String, Option<Attachment>) {
    let mut attachment = None;
    let mut rest = text.to_owned();
    for prefix in ["[audio ", "[file "] {
        if rest.starts_with(prefix)
            && let Some(close) = rest.find(']')
        {
            let header = &rest[prefix.len()..close];
            let after = rest[close + 1..].trim_start_matches(':').trim_start();
            if let Some((path, details)) = header.rsplit_once(" (") {
                let details = details.trim_end_matches(')');
                let mime = if prefix == "[audio " {
                    "audio/".to_owned() + path.rsplit('.').next().unwrap_or("wav")
                } else {
                    details.split(',').next().unwrap_or("").trim().to_owned()
                };
                let name = std::path::Path::new(path)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or(path)
                    .to_owned();
                attachment = Some(Attachment {
                    path: path.to_owned(),
                    mime,
                    name,
                    bytes: None,
                });
                rest = after.to_owned();
                break;
            }
        }
    }
    (rest.trim().to_owned(), attachment)
}

/// Adds the author role clients read to each reopened conversation entry.
pub fn history_roles(
    response: kou_protocol::HistoryResponse,
) -> Result<serde_json::Value, crate::storage::StorageError> {
    let mut value = serde_json::to_value(response)?;
    if let Some(messages) = value
        .get_mut("messages")
        .and_then(serde_json::Value::as_array_mut)
    {
        for message in messages {
            let role = match message.get("kind").and_then(serde_json::Value::as_str) {
                Some("user") => "user",
                Some("progress") => "tool",
                _ => "assistant",
            };
            if let Some(object) = message.as_object_mut() {
                object.insert(
                    "role".to_owned(),
                    serde_json::Value::String(role.to_owned()),
                );
            }
        }
    }
    Ok(value)
}

/// A compact error card from a raw provider message, pinned to the default session.
pub fn error_from_message(
    events: &EventStore,
    session_id: &str,
    message: &str,
) -> Result<i64, crate::storage::StorageError> {
    error_event(events, session_id, message, None)
}
