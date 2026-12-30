//! Pending approvals: event creation, timeout, resolution, signature/vault checks and notices.
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use kou_protocol::{
    ApprovalCard, ApprovalDoneEvent, ApprovalEvent, ApprovalReasonCode, ApprovalSide, PushEvent,
    PushOption, TextParams,
};
use serde_json::{Map, Value};
use tokio::sync::oneshot;

use super::approval_snapshot::{
    approval_timeout_ms, can_draw, draw_approval, random_hex, requires_signature,
    requires_vault_unlock, snapshot,
};
use super::messages::{session_of, spawn_notify};
use crate::gateway::devices::now_ms;
use crate::gateway::router::GatewayState;

pub const APPROVAL_EXPIRED: &str = "The approval request expired without an answer";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalOutcome {
    Once,
    Always,
    No,
    Expired,
    Unavailable,
    Interrupted,
}

impl ApprovalOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            ApprovalOutcome::Once => "once",
            ApprovalOutcome::Always => "always",
            ApprovalOutcome::No => "no",
            ApprovalOutcome::Expired => "expired",
            ApprovalOutcome::Unavailable => "unavailable",
            ApprovalOutcome::Interrupted => "interrupted",
        }
    }

    fn side(self) -> ApprovalSide {
        match self {
            ApprovalOutcome::Once => ApprovalSide::Once,
            ApprovalOutcome::Always => ApprovalSide::Always,
            _ => ApprovalSide::No,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ApprovalAbout {
    pub name: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ApprovalRequest {
    pub tool: String,
    pub reason: String,
    pub args: Option<Value>,
    pub shown: Option<Value>,
    pub recovery: Option<Value>,
    pub reason_code: Option<ApprovalReasonCode>,
    pub reason_params: Option<TextParams>,
    pub about: Option<ApprovalAbout>,
    /// Test/configuration override; absent uses `KOU_APPROVAL_TIMEOUT_MS` or five minutes.
    pub timeout_ms: Option<i64>,
}

pub struct ApprovalHandle {
    pub event: ApprovalEvent,
    pub answer: oneshot::Receiver<ApprovalOutcome>,
}

pub struct ApprovalBrief {
    pub tool: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub args: Value,
    pub request: Option<String>,
}

pub trait ApprovalDesigner: Send + Sync {
    fn approval<'a>(
        &'a self,
        brief: ApprovalBrief,
    ) -> Pin<Box<dyn Future<Output = Option<ApprovalCard>> + Send + 'a>>;
}

pub struct PendingApproval {
    pub event: ApprovalEvent,
    pub designing: bool,
    pub card: Option<ApprovalCard>,
    pub answer_tx: Option<oneshot::Sender<ApprovalOutcome>>,
    pub vault: Option<crate::vault::VaultApproval>,
}

/// What asking for a vault use produced: an open request, or an already allowed use.
pub enum ApprovalStart {
    Pending(Box<ApprovalHandle>),
    Automatic,
}

/// Creates the approval event and registers it as pending until answered or expired.
pub fn request_approval(
    state: &Arc<GatewayState>,
    req: ApprovalRequest,
    session_id: Option<&str>,
) -> Result<ApprovalHandle, String> {
    create_approval(state, req, session_id, None)
}

/// Asks for a saved account or card: an allowed use is told in the chat and not asked; any
/// other waits for the person, who may pick another offered account.
pub fn request_approval_with_vault(
    state: &Arc<GatewayState>,
    req: ApprovalRequest,
    vault: Option<crate::vault::VaultApproval>,
    session_id: Option<&str>,
) -> Result<ApprovalStart, String> {
    let Some(vault) = vault else {
        return Ok(ApprovalStart::Pending(Box::new(request_approval(
            state, req, session_id,
        )?)));
    };
    let session = session_of(state, session_id);
    super::vault_uses::spawn_tell_use(state.clone(), vault.clone(), session);
    if vault.automatic {
        return Ok(ApprovalStart::Automatic);
    }
    Ok(ApprovalStart::Pending(Box::new(create_approval(
        state,
        req,
        session_id,
        Some(vault),
    )?)))
}

fn create_approval(
    state: &Arc<GatewayState>,
    req: ApprovalRequest,
    session_id: Option<&str>,
    vault: Option<crate::vault::VaultApproval>,
) -> Result<ApprovalHandle, String> {
    let events = state
        .events
        .clone()
        .ok_or_else(|| "events unavailable".to_owned())?;
    let runtime = state.push_runtime();
    let session = session_of(state, session_id);
    let requires_sig = requires_signature(req.args.as_ref());
    let requires_vault = requires_vault_unlock(state, &req);
    let request_id = random_hex(8);
    let challenge = random_hex(32);
    let options = vec![
        PushOption {
            id: ApprovalSide::Once,
            text: "Allow".to_owned(),
        },
        PushOption {
            id: ApprovalSide::No,
            text: "No".to_owned(),
        },
    ];
    let data = snapshot(&req);
    let text = format!("{}: {} {}", req.tool, data.preview, req.reason)
        .trim()
        .to_owned();
    let timeout = req.timeout_ms.unwrap_or_else(approval_timeout_ms);
    let expires_at = now_ms() + timeout;
    let mut event = ApprovalEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(session.clone()),
        call_id: None,
        request_id: request_id.clone(),
        text,
        options,
        expires_at,
        challenge: requires_sig.then(|| challenge.clone()),
        requires_signature: requires_sig.then_some(true),
        requires_vault_unlock: requires_vault.then_some(true),
        tool: Some(req.tool.clone()),
        args: data.args.clone(),
        recovery: data.recovery.clone(),
        reason_code: req.reason_code,
        reason_params: req.reason_params.clone(),
        preview: Some(data.preview.clone()),
        details: data.details.clone(),
        details_shortened: data.details_shortened,
        recipients_shortened: data.recipients_shortened,
        designing: None,
        vault: vault.as_ref().map(|vault| Box::new(vault.payload.clone())),
    };
    let designing = can_draw(&runtime, &event);
    if designing {
        event.designing = Some(true);
    }
    let id = events
        .append_new(PushEvent::Approval(event.clone()))
        .map_err(|error| error.to_string())?;
    event.id = id;
    let (tx, rx) = oneshot::channel();
    runtime.approvals().insert(
        request_id.clone(),
        PendingApproval {
            event: event.clone(),
            designing,
            card: None,
            answer_tx: Some(tx),
            vault,
        },
    );
    let notification_body = if !req.reason.trim().is_empty() {
        format!("{}: {}", req.tool, req.reason).trim().to_owned()
    } else if !req.tool.trim().is_empty() {
        req.tool.trim().to_owned()
    } else {
        "Approval required".to_owned()
    };
    let mut extra = Map::new();
    extra.insert("sessionId".to_owned(), Value::String(session.clone()));
    extra.insert("requestId".to_owned(), Value::String(request_id.clone()));
    extra.insert("expiresAt".to_owned(), Value::Number(expires_at.into()));
    if let Some(code) = req.reason_code {
        extra.insert(
            "approvalReasonCode".to_owned(),
            serde_json::to_value(code).unwrap_or(Value::Null),
        );
    }
    if let Some(params) = &req.reason_params {
        extra.insert(
            "approvalReasonParams".to_owned(),
            serde_json::to_value(params).unwrap_or(Value::Null),
        );
    }
    if !req.tool.trim().is_empty() {
        extra.insert("tool".to_owned(), Value::String(req.tool.clone()));
    }
    if requires_sig {
        extra.insert("requiresSignature".to_owned(), Value::Bool(true));
    }
    spawn_notify(
        runtime.notify(state),
        state,
        notification_body,
        id,
        "approval",
        extra,
    );
    if designing {
        let runtime = runtime.clone();
        let events = events.clone();
        let request_id = request_id.clone();
        let event_for_draw = event.clone();
        let about = req.about.clone();
        let tool = req.tool.clone();
        tokio::spawn(async move {
            draw_approval(runtime, events, request_id, event_for_draw, about, tool).await;
        });
    }
    let runtime_timeout = runtime.clone();
    let events_timeout = events.clone();
    let state_timeout = state.clone();
    let request_id_timeout = request_id;
    tokio::spawn(async move {
        if timeout > 0 {
            tokio::time::sleep(Duration::from_millis(timeout as u64)).await;
        }
        let still_open = runtime_timeout
            .approvals()
            .contains_key(&request_id_timeout);
        if still_open {
            finish(
                &state_timeout,
                &runtime_timeout,
                &events_timeout,
                &request_id_timeout,
                ApprovalOutcome::Expired,
                false,
                Some(APPROVAL_EXPIRED.to_owned()),
            );
        }
    });
    Ok(ApprovalHandle { event, answer: rx })
}

/// Closes an open approval, records its outcome and notifies devices.
pub fn finish(
    state: &GatewayState,
    runtime: &Arc<super::PushRuntime>,
    events: &Arc<crate::gateway::event_store::EventStore>,
    request_id: &str,
    outcome: ApprovalOutcome,
    preserve: bool,
    reason: Option<String>,
) -> bool {
    let Some(entry) = runtime.approvals().remove(request_id) else {
        return false;
    };
    let event = entry.event;
    if !preserve {
        let side = outcome.side();
        let done = ApprovalDoneEvent {
            id: 0,
            at: now_ms(),
            session_id: event.session_id.clone(),
            request_id: event.request_id.clone(),
            side,
            reason: reason.clone(),
        };
        let done_id = events
            .append_new(PushEvent::ApprovalDone(done))
            .unwrap_or(0);
        if let Some(detail) = reason {
            approval_notice(events, &event, &detail);
        }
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
            Value::String(outcome.as_str().to_owned()),
        );
        let title = if outcome == ApprovalOutcome::Expired {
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
    if let Some(tx) = entry.answer_tx {
        let _ = tx.send(outcome);
    }
    true
}

pub use super::approval_notice::{approval_failure, approval_notice};
