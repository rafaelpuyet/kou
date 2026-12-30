//! Chat over HTTP: accepting a user message, persisting it and starting its turn; retrying a
//! failed turn reuses the same user event without duplicating the message.
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::{
    MessageRequest, MessageResponse, PushEvent, RetryEvent, RetryRequest, TodoAttachment, UserEvent,
};
use sha2::{Digest, Sha256};

use super::event_store::{DeliveryAppend, EventStore};
use super::http;
use super::read_state::read_by_writing;
use super::router::{GatewayState, is_authorized};
use super::scope::{default_session_id, in_session, resolve_session};
use super::turn::TurnRequest;
use crate::session::{TranscriptMessage, TranscriptRole};

pub async fn message(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request: MessageRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    if !request.delivery_id_is_valid()
        || !request.session_id_is_valid()
        || request.reply_to.is_some_and(|id| id <= 0)
    {
        return http::invalid_request();
    }
    let Some(todo) = sanitize_todo(request.todo) else {
        return http::invalid_request();
    };
    let text = request.text.trim().to_owned();
    if text.is_empty() && todo.is_none() {
        return http::error(StatusCode::BAD_REQUEST, "empty text");
    }
    if text.chars().count() > http::MAX_TEXT {
        return http::error(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("the message exceeds {} characters", http::MAX_TEXT),
        );
    }
    let Some(runner) = state.turn_runner.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "channel has no agent");
    };
    let Some(sessions) = state.sessions.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    };
    let session_id = match resolve_session(&state, request.session_id.as_deref()) {
        Ok(id) => id,
        Err(response) => return response,
    };
    let Some(events) = state.events.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "events unavailable");
    };
    let reply_to = request
        .reply_to
        .filter(|id| reply_target_exists(&events, *id));
    let event = PushEvent::User(UserEvent {
        id: 0,
        at: super::devices::now_ms(),
        session_id: Some(session_id.clone()),
        text: text.clone(),
        reply_to,
        todo: todo.clone(),
        attachment: None,
        attachments: None,
        upload_id: request.delivery_id.clone(),
    });
    let event_id = match &request.delivery_id {
        Some(delivery_id) => {
            let hash = delivery_hash(&session_id, &text, request.reply_to, todo.as_ref());
            match events.append_user_delivery(event, delivery_id, &hash) {
                Ok(DeliveryAppend::Inserted(id)) => id,
                Ok(DeliveryAppend::Duplicate) => {
                    return http::json(StatusCode::ACCEPTED, MessageResponse { ok: true });
                }
                Ok(DeliveryAppend::Conflict) => {
                    return http::error(StatusCode::CONFLICT, "delivery_id_conflict");
                }
                Err(_) => return internal(),
            }
        }
        None => match events.append_dispatch(event) {
            Ok(id) => id,
            Err(_) => return internal(),
        },
    };
    if sessions
        .append_messages(
            &session_id,
            &[TranscriptMessage::new(TranscriptRole::User, text.clone())],
        )
        .is_err()
    {
        return internal();
    }
    let default_id = match default_session_id(&state) {
        Ok(id) => id,
        Err(response) => return response,
    };
    if read_by_writing(&state, &events, &session_id, &default_id, event_id).is_err() {
        return internal();
    }
    let turn = TurnRequest {
        session_id,
        text,
        user_message_id: event_id,
        reply_to,
        todo,
        retry: false,
        name: None,
        resume: None,
        voice: None,
        events,
        sessions,
    };
    let response = http::json(StatusCode::ACCEPTED, MessageResponse { ok: true });
    state
        .push_runtime()
        .turns()
        .enqueue(state.clone(), runner, turn);
    response
}

pub async fn retry(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let request: RetryRequest = match http::parse_body(&body, true) {
        Ok(request) => request,
        Err(response) => return response,
    };
    if request.user_message_id.is_some_and(|id| id <= 0)
        || request.error_id.is_some_and(|id| id <= 0)
        || request
            .session_id
            .as_deref()
            .is_some_and(|id| id.trim().is_empty())
    {
        return http::invalid_request();
    }
    let Some(runner) = state.turn_runner.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "channel has no agent");
    };
    let Some(sessions) = state.sessions.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "sessions unavailable");
    };
    let session_id = match resolve_session(&state, request.session_id.as_deref()) {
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
    if let Some(id) = request.user_message_id
        && let Ok(Some(PushEvent::User(user))) = events.event(id)
        && is_retired_draft(&user)
        && in_session(&PushEvent::User(user), &session_id, &default_id)
    {
        return http::error(
            StatusCode::CONFLICT,
            "draft approval is retired; check what completed before resuming",
        );
    }
    let Some(target) =
        find_retry_target(&events, request.user_message_id, &session_id, &default_id)
    else {
        return http::error(StatusCode::NOT_FOUND, "nothing to retry");
    };
    let error_id = retry_error_for(&events, &target, &session_id, &default_id, request.error_id);
    if request.error_id.is_some() && request.error_id != error_id {
        return http::error(StatusCode::BAD_REQUEST, "invalid error target");
    }
    let retry_event = PushEvent::Retry(RetryEvent {
        id: 0,
        at: super::devices::now_ms(),
        session_id: Some(session_id.clone()),
        user_message_id: target.id,
        error_id,
    });
    if events.append_dispatch(retry_event).is_err() {
        return internal();
    }
    let turn = TurnRequest {
        session_id,
        text: target.text.clone(),
        user_message_id: target.id,
        reply_to: target.reply_to,
        todo: target.todo.clone(),
        retry: true,
        name: None,
        resume: None,
        voice: None,
        events,
        sessions,
    };
    let response = http::json(StatusCode::ACCEPTED, MessageResponse { ok: true });
    state
        .push_runtime()
        .turns()
        .enqueue(state.clone(), runner, turn);
    response
}

fn sanitize_todo(todo: Option<kou_protocol::TodoRequest>) -> Option<Option<TodoAttachment>> {
    let Some(todo) = todo else {
        return Some(None);
    };
    let id = todo.id.trim();
    let title = todo.title.trim();
    if id.is_empty() || title.is_empty() {
        return None;
    }
    let due = todo
        .due
        .as_deref()
        .map(str::trim)
        .filter(|due| !due.is_empty())
        .map(str::to_owned);
    Some(Some(TodoAttachment {
        id: id.to_owned(),
        title: title.to_owned(),
        due,
    }))
}

fn delivery_hash(
    session_id: &str,
    text: &str,
    reply_to: Option<i64>,
    todo: Option<&TodoAttachment>,
) -> String {
    let payload = serde_json::json!([session_id, text, reply_to, todo]);
    let mut hasher = Sha256::new();
    hasher.update(payload.to_string().as_bytes());
    format!("{:x}", hasher.finalize())
}

fn reply_target_exists(events: &EventStore, id: i64) -> bool {
    matches!(
        events.event(id),
        Ok(Some(
            PushEvent::Message(_)
                | PushEvent::User(_)
                | PushEvent::Notice(_)
                | PushEvent::Question(_)
                | PushEvent::View(_)
                | PushEvent::Call(_)
                | PushEvent::Approval(_)
                | PushEvent::Error(_)
        ))
    )
}

fn is_retired_draft(event: &UserEvent) -> bool {
    event.text.trim_start().starts_with("[draft approved]")
}

fn find_retry_target(
    events: &EventStore,
    user_message_id: Option<i64>,
    session_id: &str,
    default_id: &str,
) -> Option<UserEvent> {
    if let Some(id) = user_message_id {
        let Ok(Some(PushEvent::User(user))) = events.event(id) else {
            return None;
        };
        if is_retired_draft(&user)
            || !in_session(&PushEvent::User(user.clone()), session_id, default_id)
        {
            return None;
        }
        return Some(user);
    }
    let mut before = i64::MAX;
    loop {
        let page = events
            .retry_events(session_id, default_id, "user", (0, before), false, 64)
            .ok()?;
        if page.is_empty() {
            return None;
        }
        for event in page {
            if let PushEvent::User(user) = &event
                && !is_retired_draft(user)
            {
                return Some(user.clone());
            }
            before = event.id();
        }
    }
}

fn superseded_error_for(
    events: &EventStore,
    target: &UserEvent,
    session_id: &str,
    default_id: &str,
) -> Option<i64> {
    let next_user = events
        .retry_events(
            session_id,
            default_id,
            "user",
            (target.id, i64::MAX),
            true,
            1,
        )
        .ok()?
        .into_iter()
        .next()
        .map(|event| event.id());
    let mut before = i64::MAX;
    loop {
        let errors = events
            .retry_events(
                session_id,
                default_id,
                "error",
                (target.id, before),
                false,
                64,
            )
            .ok()?;
        if errors.is_empty() {
            return None;
        }
        for event in errors {
            if let PushEvent::Error(error) = &event {
                let owned = error.user_message_id == Some(target.id);
                let inferred = error.user_message_id.is_none()
                    && next_user.is_none_or(|next_id| error.id < next_id);
                if owned || inferred {
                    return Some(error.id);
                }
            }
            before = event.id();
        }
    }
}

fn retry_error_for(
    events: &EventStore,
    target: &UserEvent,
    session_id: &str,
    default_id: &str,
    requested: Option<i64>,
) -> Option<i64> {
    if let Some(error_id) = requested
        && let Ok(Some(PushEvent::Error(candidate))) = events.event(error_id)
        && in_session(&PushEvent::Error(candidate.clone()), session_id, default_id)
        && candidate.id > target.id
    {
        let range = (target.id, i64::MAX);
        let next_user = events
            .retry_events(session_id, default_id, "user", range, true, 1)
            .ok()
            .and_then(|page| page.into_iter().next())
            .map(|event| event.id());
        let owned = candidate.user_message_id == Some(target.id);
        let inferred = candidate.user_message_id.is_none()
            && next_user.is_none_or(|next_id| candidate.id < next_id);
        if owned || inferred {
            return Some(candidate.id);
        }
    }
    superseded_error_for(events, target, session_id, default_id)
}

fn internal() -> Response {
    http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal")
}
