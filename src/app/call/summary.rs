//! Persists the final call summary into the permanent event feed.
use std::path::Path;

use kou_protocol::events::push::{CallAudio, CallEvent};
use kou_protocol::{CallEnding, InitiatorKind, PushEvent};

use crate::app::compose::gateway::GatewayBinding;
use crate::gateway::call::CallSummary;
use crate::gateway::call::recording::incomplete_calls;
use crate::gateway::call::recording_recover::recover_call;
use crate::gateway::event_store::EventStore;
use crate::gateway::router::GatewayState;

fn resolve_session(state: Option<&GatewayState>, wanted: Option<&str>) -> String {
    let wanted = wanted.map(str::trim).filter(|value| !value.is_empty());
    let Some(state) = state else {
        return wanted.unwrap_or("kou").to_owned();
    };
    let Some(sessions) = state.sessions.as_ref() else {
        return wanted.unwrap_or("kou").to_owned();
    };
    if let Some(wanted) = wanted
        && let Ok(id) = sessions.resolve_session_id(Some(wanted))
    {
        return id;
    }
    sessions
        .default_session_id()
        .unwrap_or_else(|_| "kou".to_owned())
}

fn parse_kind(raw: &str) -> InitiatorKind {
    match raw {
        "notification" => InitiatorKind::Notification,
        "agent" => InitiatorKind::Agent,
        "routine" | "worker" => InitiatorKind::Routine,
        _ => InitiatorKind::User,
    }
}

fn origin(events: &EventStore, summary: &CallSummary) -> (String, InitiatorKind, Option<String>) {
    if let Ok(Some(PushEvent::CallRequest(request))) =
        events.by_reference("call-request", &summary.id)
    {
        return (
            request.initiator.clone(),
            request
                .initiator_kind
                .unwrap_or_else(|| parse_kind(&request.initiator)),
            request.initiator_title.clone(),
        );
    }
    let kind = parse_kind(&summary.initiator);
    let title = (summary.initiator != "user" && summary.initiator != "agent")
        .then(|| summary.initiator.clone());
    (summary.initiator.clone(), kind, title)
}

/// Saves the calls that a crash cut, with everything that was on disk.
pub fn restore_call_history(binding: &GatewayBinding, data_dir: &Path) -> Result<(), String> {
    for call in incomplete_calls(data_dir)? {
        let known = binding
            .events()
            .and_then(|events| events.by_reference("call", &call.id).ok().flatten());
        if known.is_some() {
            continue;
        }
        let cut = recover_call(data_dir, &call.id, call.started_at, &call.initiator)?;
        let summary = CallSummary {
            id: cut.id.clone(),
            started_at: cut.started_at,
            ended_at: cut.ended_at,
            turns: cut.turns.clone(),
            ending: if cut.ending == "unanswered" {
                CallEnding::Unanswered
            } else {
                CallEnding::Interrupted
            },
            audio: Some(cut.audio.to_owned()),
            chat_session_id: cut.chat_session_id.clone(),
            initiator: cut.initiator.clone(),
        };
        persist(binding, summary, true);
        cut.settle();
    }
    Ok(())
}

/// Appends the call event to the gateway feed when it is available.
pub fn persist_call_summary(binding: &GatewayBinding, summary: CallSummary) {
    persist(binding, summary, false);
}

fn persist(binding: &GatewayBinding, summary: CallSummary, recovered: bool) {
    let state = binding.state();
    let session_id = resolve_session(state.as_deref(), summary.chat_session_id.as_deref());
    let events = binding
        .events()
        .or_else(|| state.as_ref().and_then(|state| state.events.clone()));
    let Some(events) = events else {
        return;
    };
    let (initiator, initiator_kind, initiator_title) = origin(&events, &summary);
    let duration_ms = (summary.ended_at - summary.started_at).max(0);
    let duration_seconds = ((duration_ms as f64) / 1000.0).round() as i64;
    let audio = summary.audio.as_deref().map(|value| {
        if value == "ready" {
            CallAudio::Ready
        } else {
            CallAudio::Incomplete
        }
    });
    let event = PushEvent::Call(CallEvent {
        id: 0,
        at: summary.ended_at,
        session_id: Some(session_id),
        call_id: Some(summary.id.clone()),
        audio,
        duration_seconds: if recovered {
            duration_seconds
        } else {
            duration_seconds.max(1)
        },
        turns: summary.turns.clone(),
        ending: Some(summary.ending),
        started_at: Some(summary.started_at),
        items: events
            .call_items(&summary.id)
            .ok()
            .filter(|items| !items.is_empty()),
        initiator: Some(initiator),
        initiator_kind: Some(initiator_kind),
        initiator_title,
    });
    let _ = events.append_new(event);
}
