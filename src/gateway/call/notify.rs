//! Call feed events and phone notifications shared by invitations and live calls.
use std::sync::Arc;

use kou_protocol::events::push::{
    CallEvent, CallLiveEvent, CallRequestDoneEvent, CallRequestEvent,
};
use kou_protocol::{
    CallEnding, InitiatorKind, NoticeCode, NoticeEvent, PushEvent, TextParam, TextParams,
};
use serde_json::{Map, Value};

use super::invites::InviteEvent;
use super::on_screen::OnScreen;
use crate::gateway::devices::now_ms;
use crate::gateway::event_store::{CallLink, EventStore, event_session_id};
use crate::gateway::push::messages::{session_of, spawn_notify};
use crate::gateway::router::{GatewayState, Shared};

fn parse_kind(raw: &str) -> Option<InitiatorKind> {
    match raw {
        "routine" => Some(InitiatorKind::Routine),
        "notification" => Some(InitiatorKind::Notification),
        "agent" => Some(InitiatorKind::Agent),
        "user" => Some(InitiatorKind::User),
        _ => None,
    }
}

fn fallback_kind(initiator: &str) -> InitiatorKind {
    match initiator {
        "agent" => InitiatorKind::Agent,
        "user" => InitiatorKind::User,
        _ => InitiatorKind::Routine,
    }
}

fn call_origin(events: &EventStore, call_id: &str) -> (String, InitiatorKind, Option<String>) {
    if let Ok(Some(PushEvent::CallRequest(request))) = events.by_reference("call-request", call_id)
    {
        let kind = request
            .initiator_kind
            .unwrap_or_else(|| fallback_kind(&request.initiator));
        return (request.initiator, kind, request.initiator_title);
    }
    ("user".to_owned(), InitiatorKind::User, None)
}

struct RequestNotice<'a> {
    call_id: &'a str,
    reason: &'a str,
    expires_at: i64,
    initiator: &'a str,
    initiator_kind: &'a str,
    initiator_title: &'a str,
    session_id: Option<&'a str>,
}

fn publish_request(state: &GatewayState, events: &EventStore, request: RequestNotice<'_>) {
    let session = session_of(state, request.session_id);
    let saved = match events.append_new(PushEvent::CallRequest(CallRequestEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(session.clone()),
        call_id: request.call_id.to_owned(),
        reason: request.reason.to_owned(),
        expires_at: request.expires_at,
        initiator: request.initiator.to_owned(),
        initiator_kind: parse_kind(request.initiator_kind),
        initiator_title: Some(request.initiator_title.to_owned()),
    })) {
        Ok(id) => id,
        Err(_) => return,
    };
    let origin = if request.initiator_title.is_empty() {
        request.initiator
    } else {
        request.initiator_title
    };
    let mut params = TextParams::new();
    params.insert("origin".to_owned(), TextParam::Text(origin.to_owned()));
    params.insert(
        "initiatorTitle".to_owned(),
        TextParam::Text(request.initiator_title.to_owned()),
    );
    if !request.reason.trim().is_empty() {
        params.insert(
            "reason".to_owned(),
            TextParam::Text(request.reason.to_owned()),
        );
    }
    let _ = events.append_new(PushEvent::Notice(NoticeEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(session.clone()),
        text: format!("[call started by {origin}] {}", request.reason),
        code: Some(NoticeCode::CallStarted),
        params: Some(params),
    }));
    let mut extra = Map::new();
    extra.insert(
        "callId".to_owned(),
        Value::String(request.call_id.to_owned()),
    );
    extra.insert("sessionId".to_owned(), Value::String(session.clone()));
    extra.insert(
        "reason".to_owned(),
        Value::String(request.reason.to_owned()),
    );
    extra.insert(
        "initiatorKind".to_owned(),
        Value::String(request.initiator_kind.to_owned()),
    );
    extra.insert(
        "initiatorTitle".to_owned(),
        Value::String(request.initiator_title.to_owned()),
    );
    extra.insert(
        "expiresAt".to_owned(),
        Value::Number(request.expires_at.into()),
    );
    let name = state
        .instance_name
        .clone()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "kou".to_owned());
    extra.insert("name".to_owned(), Value::String(name));
    let body = if request.reason.is_empty() {
        "is calling you".to_owned()
    } else {
        request.reason.to_owned()
    };
    let notify = state.push_runtime().notify(state);
    spawn_notify(notify, state, body, saved, "call-request", extra);
}

fn publish_done(
    state: &GatewayState,
    events: &EventStore,
    call_id: &str,
    answered: bool,
    session_id: Option<&str>,
) {
    let session = session_of(state, session_id);
    let saved = match events.append_new(PushEvent::CallRequestDone(CallRequestDoneEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(session.clone()),
        call_id: call_id.to_owned(),
        answered,
    })) {
        Ok(id) => id,
        Err(_) => return,
    };
    if !answered {
        let (initiator, initiator_kind, initiator_title) = call_origin(events, call_id);
        let _ = events.append_new(PushEvent::Call(CallEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(session.clone()),
            call_id: Some(call_id.to_owned()),
            audio: None,
            duration_seconds: 0,
            turns: Vec::new(),
            ending: Some(CallEnding::Unanswered),
            started_at: None,
            items: None,
            initiator: Some(initiator),
            initiator_kind: Some(initiator_kind),
            initiator_title,
        }));
    }
    let mut extra = Map::new();
    extra.insert("callId".to_owned(), Value::String(call_id.to_owned()));
    extra.insert("sessionId".to_owned(), Value::String(session));
    let notify = state.push_runtime().notify(state);
    spawn_notify(
        notify,
        state,
        "Call ended".to_owned(),
        saved,
        "call-request-done",
        extra,
    );
}

pub(crate) fn publish_invite(state: &GatewayState, event: &InviteEvent) {
    let Some(events) = state.events.as_ref() else {
        return;
    };
    match event {
        InviteEvent::Request {
            call_id,
            reason,
            expires_at,
            initiator,
            initiator_kind,
            initiator_title,
            session_id,
        } => publish_request(
            state,
            events,
            RequestNotice {
                call_id,
                reason,
                expires_at: *expires_at,
                initiator,
                initiator_kind,
                initiator_title,
                session_id: session_id.as_deref(),
            },
        ),
        InviteEvent::Done {
            call_id,
            answered,
            session_id,
        } => publish_done(state, events, call_id, *answered, session_id.as_deref()),
    }
}

fn publish_call_live(state: &GatewayState, call_id: &str, session_id: Option<&str>) {
    let Some(events) = state.events.as_ref() else {
        return;
    };
    let session = session_of(state, session_id);
    let _ = events.append_new(PushEvent::CallLive(CallLiveEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(session),
        call_id: call_id.to_owned(),
    }));
}

pub(crate) fn configure(state: &Shared) {
    if let Some(events) = &state.events {
        let (holding, speaking) = (Arc::downgrade(&state.calls), Arc::downgrade(&state.calls));
        events.link_calls(CallLink {
            of: Box::new(move |session| holding.upgrade()?.call_in(session)),
            sent: Box::new(move |event| {
                let kind = match event {
                    PushEvent::Approval(_) => OnScreen::Approval,
                    PushEvent::Handoff(_) => OnScreen::Handoff,
                    _ => return,
                };
                if let (Some(calls), Some(session)) = (speaking.upgrade(), event_session_id(event))
                {
                    calls.announce(session, kind);
                }
            }),
        });
    }
    let weak = Arc::downgrade(state);
    state.calls.invites().configure(
        Arc::new(move |event| {
            if let Some(state) = weak.upgrade() {
                publish_invite(&state, &event);
            }
        }),
        state.data_dir.clone(),
        None,
    );
    let weak = Arc::downgrade(state);
    state
        .calls
        .set_on_open(Arc::new(move |call_id, session_id| {
            if let Some(state) = weak.upgrade() {
                publish_call_live(&state, call_id, session_id);
            }
        }));
}
