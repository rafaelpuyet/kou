//! What the devices are told about a ringing invitation.
use std::sync::Arc;

use crate::gateway::devices::now_ms;
use kou_protocol::events::push::{CallRequestDoneEvent, CallRequestEvent};
use kou_protocol::{InitiatorKind, PushEvent};

pub type PublishInvite = Arc<dyn Fn(InviteEvent) + Send + Sync>;

fn parse_initiator_kind(raw: &str) -> Option<InitiatorKind> {
    match raw {
        "routine" => Some(InitiatorKind::Routine),
        "notification" => Some(InitiatorKind::Notification),
        "agent" => Some(InitiatorKind::Agent),
        "user" => Some(InitiatorKind::User),
        _ => None,
    }
}

/// The permanent-feed event that mirrors a ringing invitation update.
pub fn invite_push_event(event: &InviteEvent) -> PushEvent {
    match event {
        InviteEvent::Request {
            call_id,
            reason,
            expires_at,
            initiator,
            initiator_kind,
            initiator_title,
            session_id,
        } => PushEvent::CallRequest(CallRequestEvent {
            id: 0,
            at: now_ms(),
            session_id: session_id.clone(),
            call_id: call_id.clone(),
            reason: reason.clone(),
            expires_at: *expires_at,
            initiator: initiator.clone(),
            initiator_kind: parse_initiator_kind(initiator_kind.as_str()),
            initiator_title: Some(initiator_title.clone()),
        }),
        InviteEvent::Done {
            call_id,
            answered,
            session_id,
        } => PushEvent::CallRequestDone(CallRequestDoneEvent {
            id: 0,
            at: now_ms(),
            session_id: session_id.clone(),
            call_id: call_id.clone(),
            answered: *answered,
        }),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum InviteEvent {
    Request {
        call_id: String,
        reason: String,
        expires_at: i64,
        initiator: String,
        initiator_kind: String,
        initiator_title: String,
        session_id: Option<String>,
    },
    Done {
        call_id: String,
        answered: bool,
        session_id: Option<String>,
    },
}
