//! Prompt recovery on restart: open approvals and handoffs left in the event store are
//! closed with the same outcomes the baseline produces.
use std::collections::HashMap;
use std::sync::Arc;

use kou_protocol::{
    ApprovalDoneEvent, ApprovalEvent, ApprovalSide, HandoffDoneEvent, HandoffStatus, PushEvent,
};
use serde_json::{Map, Value};

use super::devices::now_ms;
use super::push::approvals::{APPROVAL_EXPIRED, approval_notice};
use super::push::messages::spawn_notify;
use super::push::recovery::{executor_for, recovery_call, spawn_restored};
use super::router::GatewayState;

pub use super::push::recovery::{
    RecoveredApproval, RecoveryExecutor, forget_approval_recovery, install_approval_recovery,
};

const RECOVERY_UNAVAILABLE: &str = "Approval recovery is unavailable";

fn close_restored_approval(
    state: &Arc<GatewayState>,
    events: &Arc<super::event_store::EventStore>,
    runtime: &Arc<super::push::PushRuntime>,
    event: &ApprovalEvent,
    detail: &str,
    expired: bool,
) {
    let done = ApprovalDoneEvent {
        id: 0,
        at: now_ms(),
        session_id: event.session_id.clone(),
        request_id: event.request_id.clone(),
        side: ApprovalSide::No,
        reason: Some(detail.to_owned()),
    };
    let done_id = events
        .append_new(PushEvent::ApprovalDone(done))
        .unwrap_or(0);
    approval_notice(events, event, detail);
    let mut extra = Map::new();
    if let Some(session) = &event.session_id {
        extra.insert("sessionId".to_owned(), Value::String(session.clone()));
    }
    extra.insert(
        "requestId".to_owned(),
        Value::String(event.request_id.clone()),
    );
    extra.insert(
        "side".to_owned(),
        Value::String(if expired { "expired" } else { "unavailable" }.to_owned()),
    );
    let title = if expired {
        "Approval expired"
    } else {
        "Approval resolved"
    };
    spawn_notify(
        runtime.notify(state),
        state,
        title.to_owned(),
        done_id,
        "approval-done",
        extra,
    );
}

fn needs_live_context(event: &ApprovalEvent) -> bool {
    let action = event
        .args
        .as_ref()
        .and_then(Value::as_object)
        .and_then(|object| object.get("action"))
        .and_then(Value::as_str);
    match event.tool.as_deref() {
        Some("browser") => action != Some("open") && action != Some("search"),
        Some("process_manage") => action != Some("list"),
        Some("vault") => true,
        _ => false,
    }
}

fn validate_restored(event: &ApprovalEvent, executor: &dyn RecoveryExecutor) -> Result<(), String> {
    if event.tool.is_none() || event.recovery.as_ref().and_then(recovery_call).is_none() {
        return Err("The saved approval is missing its tool call".to_owned());
    }
    if needs_live_context(event) {
        return Err("The tool context changed since the approval was requested".to_owned());
    }
    executor.prepare(event)
}

/// Runs once per push runtime, before the first request is handled.
pub fn ensure_recovered(state: &Arc<GatewayState>) {
    let Some(events) = state.events.clone() else {
        return;
    };
    let runtime = state.push_runtime();
    if !runtime.claim_recovery() {
        return;
    }
    let Ok(pending) = events.pending() else {
        return;
    };
    let mut approvals: HashMap<String, ApprovalEvent> = HashMap::new();
    let mut handoffs: Vec<(String, Option<String>)> = Vec::new();
    for event in pending {
        match event {
            PushEvent::Approval(approval) => {
                approvals.insert(approval.request_id.clone(), approval);
            }
            PushEvent::ApprovalDone(done) => {
                approvals.remove(&done.request_id);
            }
            PushEvent::Handoff(handoff) => {
                handoffs.retain(|(id, _)| id != &handoff.handoff_id);
                handoffs.push((handoff.handoff_id, handoff.session_id));
            }
            PushEvent::HandoffDone(done) => {
                handoffs.retain(|(id, _)| id != &done.handoff_id);
            }
            _ => {}
        }
    }
    for (handoff_id, session_id) in handoffs {
        let done = HandoffDoneEvent {
            id: 0,
            at: now_ms(),
            session_id,
            handoff_id,
            status: HandoffStatus::Expired,
        };
        let _ = events.append_new(PushEvent::HandoffDone(done));
    }
    let now = now_ms();
    let executor = executor_for(state);
    for event in approvals.values() {
        if runtime.approvals().contains_key(&event.request_id) {
            continue;
        }
        if event.expires_at <= now {
            close_restored_approval(state, &events, &runtime, event, APPROVAL_EXPIRED, true);
            continue;
        }
        let Some(executor) = executor.clone() else {
            close_restored_approval(state, &events, &runtime, event, RECOVERY_UNAVAILABLE, false);
            continue;
        };
        if let Err(reason) = validate_restored(event, executor.as_ref()) {
            close_restored_approval(state, &events, &runtime, event, &reason, false);
            continue;
        }
        spawn_restored(state, &runtime, &events, event.clone(), executor);
    }
}
