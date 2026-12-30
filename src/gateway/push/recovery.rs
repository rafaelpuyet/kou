//! Runtime hook and execution of approvals restored from the event store.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::future::BoxFuture;
use kou_protocol::{ApprovalEvent, NoticeCode, NoticeEvent, PushEvent, TextParam, TextParams};
use serde_json::Value;
use tokio::sync::oneshot;

use super::approval_details::redact;
use super::approval_snapshot::{can_draw, draw_approval};
use super::approvals::{
    APPROVAL_EXPIRED, ApprovalOutcome, PendingApproval, approval_notice, finish,
};
use super::messages::session_of;
use crate::gateway::devices::now_ms;
use crate::gateway::event_store::EventStore;
use crate::gateway::router::GatewayState;
use crate::gateway::turn::TurnRequest;
use crate::llm::message_media::to_transcript_message;
use crate::llm::messages::{ChatMessage, ToolCall, ToolFunction};
use crate::session::{TranscriptMessage, TranscriptRole};
use crate::tools::context::SavedToolCall;
use crate::tools::gate::ToolBlocked;

type Registry = Mutex<HashMap<PathBuf, Arc<dyn RecoveryExecutor>>>;

static EXECUTORS: OnceLock<Registry> = OnceLock::new();

fn registry() -> &'static Registry {
    EXECUTORS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key(data_dir: &Path) -> PathBuf {
    std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf())
}

/// Registers the executor that re-runs restored approvals for one data directory.
pub fn install_approval_recovery(data_dir: &Path, executor: Arc<dyn RecoveryExecutor>) {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key(data_dir), executor);
}

pub fn forget_approval_recovery(data_dir: &Path) {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&key(data_dir));
}

pub(crate) fn executor_for(state: &GatewayState) -> Option<Arc<dyn RecoveryExecutor>> {
    let data_dir = state.data_dir.as_deref()?;
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key(data_dir))
        .cloned()
}

/// A restored approval handed to the executor. `recovery` is the saved recovery payload.
#[derive(Debug, Clone)]
pub struct RecoveredApproval {
    pub request_id: String,
    pub session_id: Option<String>,
    pub tool: String,
    pub args: Value,
    pub recovery: Value,
    pub event: ApprovalEvent,
}

pub fn recovery_call(recovery: &Value) -> Option<SavedToolCall> {
    let call = recovery.get("call")?;
    let name = call.get("name")?.as_str()?.to_owned();
    let input = call.get("input").cloned().unwrap_or(Value::Null);
    Some(SavedToolCall { name, input })
}

pub fn recovery_session_id(recovery: &Value) -> Option<&str> {
    recovery.get("sessionId").and_then(Value::as_str)
}

pub fn recovery_context(recovery: &Value) -> Option<&str> {
    recovery.get("context").and_then(Value::as_str)
}

impl RecoveredApproval {
    pub fn call(&self) -> SavedToolCall {
        recovery_call(&self.recovery).unwrap_or_else(|| SavedToolCall {
            name: self.tool.clone(),
            input: self.args.clone(),
        })
    }

    pub fn recovery_session_id(&self) -> Option<&str> {
        recovery_session_id(&self.recovery).or(self.session_id.as_deref())
    }

    pub fn context(&self) -> Option<&str> {
        recovery_context(&self.recovery)
    }
}

/// Re-runs one restored tool call and delivers its output through the normal conversation.
pub trait RecoveryExecutor: Send + Sync {
    /// Restore-time check: a failure closes the approval as unavailable with this reason.
    fn prepare(&self, _event: &ApprovalEvent) -> Result<(), String> {
        Ok(())
    }

    fn run<'a>(&'a self, request: RecoveredApproval) -> BoxFuture<'a, Result<String, String>>;

    /// Handles a restored denial; audit belongs here when the executor has a policy.
    fn deny<'a>(&'a self, _request: RecoveredApproval) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

fn request_of(event: &ApprovalEvent) -> RecoveredApproval {
    RecoveredApproval {
        request_id: event.request_id.clone(),
        session_id: event.session_id.clone(),
        tool: event.tool.clone().unwrap_or_default(),
        args: event.args.clone().unwrap_or(Value::Null),
        recovery: event.recovery.clone().unwrap_or(Value::Null),
        event: event.clone(),
    }
}

fn resolved_session(state: &GatewayState, event: &ApprovalEvent) -> String {
    let from_recovery = event
        .recovery
        .as_ref()
        .and_then(recovery_session_id)
        .map(str::to_owned);
    session_of(
        state,
        from_recovery.as_deref().or(event.session_id.as_deref()),
    )
}

fn append_tool_exchange(
    state: &GatewayState,
    event: &ApprovalEvent,
    session_id: &str,
    call: &SavedToolCall,
    output: &str,
) {
    let Some(sessions) = state.sessions.as_ref() else {
        return;
    };
    let tool_call = ToolCall {
        id: event.request_id.clone(),
        kind: "function".to_owned(),
        function: ToolFunction {
            name: call.name.clone(),
            arguments: serde_json::to_string(&call.input).unwrap_or_else(|_| "{}".to_owned()),
        },
    };
    let result = ChatMessage::tool_result(&tool_call, output);
    let request = ChatMessage::Assistant {
        content: None,
        tool_calls: Some(vec![tool_call]),
        reasoning_content: None,
    };
    let _ = sessions.append_messages(session_id, &[&request, &result].map(to_transcript_message));
}

fn emit_action_notice(events: &EventStore, event: &ApprovalEvent, session_id: &str, detail: &str) {
    let mut params = TextParams::new();
    params.insert(
        "requestId".to_owned(),
        TextParam::Text(event.request_id.clone()),
    );
    params.insert(
        "reason".to_owned(),
        TextParam::Text("tool-failed".to_owned()),
    );
    let _ = events.append_new(PushEvent::Notice(NoticeEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(session_id.to_owned()),
        text: format!("Approval {}: {}", event.request_id, detail),
        code: Some(NoticeCode::ApprovalFailed),
        params: Some(params),
    }));
}

fn continue_after_approval(
    state: &Arc<GatewayState>,
    events: &Arc<EventStore>,
    event: &ApprovalEvent,
    session_id: &str,
    call: &SavedToolCall,
    output: &str,
) {
    append_tool_exchange(state, event, session_id, call, output);
    let continuation = format!(
        "The result of the approved tool call {} is in the conversation. Continue from that result without repeating the call.",
        event.request_id
    );
    let Some(sessions) = state.sessions.clone() else {
        return;
    };
    let synthetic_user = TranscriptMessage {
        role: TranscriptRole::User,
        content: continuation.clone(),
        name: Some("approval".to_owned()),
        at: None,
        raw: None,
    };
    let _ = sessions.append_messages(session_id, &[synthetic_user]);
    let Some(runner) = state.turn_runner.clone() else {
        return;
    };
    let turn = TurnRequest {
        session_id: session_id.to_owned(),
        text: continuation,
        user_message_id: event.id,
        reply_to: None,
        todo: None,
        retry: false,
        name: Some("approval".to_owned()),
        resume: None,
        voice: None,
        events: events.clone(),
        sessions,
    };
    state
        .push_runtime()
        .turns()
        .enqueue(state.clone(), runner, turn);
}

async fn run_once(
    state: Arc<GatewayState>,
    events: Arc<EventStore>,
    event: ApprovalEvent,
    executor: Arc<dyn RecoveryExecutor>,
) {
    let request = request_of(&event);
    let call = request.call();
    let session_id = resolved_session(&state, &event);
    let output = match executor.run(request).await {
        Ok(output) => output,
        Err(error) => {
            let detail = redact(&error);
            emit_action_notice(&events, &event, &session_id, &detail);
            detail
        }
    };
    continue_after_approval(&state, &events, &event, &session_id, &call, &output);
}

async fn run_denied(
    state: Arc<GatewayState>,
    events: Arc<EventStore>,
    event: ApprovalEvent,
    executor: Arc<dyn RecoveryExecutor>,
) {
    let request = request_of(&event);
    let call = request.call();
    let session_id = resolved_session(&state, &event);
    match executor.deny(request).await {
        Ok(()) => {
            let denied = ToolBlocked::user_denied(&call.name, "denied by user").to_string();
            append_tool_exchange(&state, &event, &session_id, &call, &denied);
        }
        Err(error) => approval_notice(&events, &event, &redact(&error)),
    }
}

/// Registers a restored approval as answerable, with its timeout and recovery handler.
pub(crate) fn spawn_restored(
    state: &Arc<GatewayState>,
    runtime: &Arc<super::PushRuntime>,
    events: &Arc<EventStore>,
    event: ApprovalEvent,
    executor: Arc<dyn RecoveryExecutor>,
) {
    let request_id = event.request_id.clone();
    let designing = event.designing == Some(true) && can_draw(runtime, &event);
    let (tx, rx) = oneshot::channel();
    runtime.approvals().insert(
        request_id.clone(),
        PendingApproval {
            event: event.clone(),
            designing,
            card: None,
            answer_tx: Some(tx),
            vault: None,
        },
    );
    if designing {
        let runtime = runtime.clone();
        let events = events.clone();
        let request_id = request_id.clone();
        let event = event.clone();
        let tool = event.tool.clone().unwrap_or_default();
        tokio::spawn(async move {
            draw_approval(runtime, events, request_id, event, None, tool).await;
        });
    }
    let state_timeout = state.clone();
    let runtime_timeout = runtime.clone();
    let events_timeout = events.clone();
    let request_timeout = request_id.clone();
    let expires_at = event.expires_at;
    tokio::spawn(async move {
        let delay = (expires_at - now_ms()).max(0) as u64;
        tokio::time::sleep(Duration::from_millis(delay)).await;
        if runtime_timeout.approvals().contains_key(&request_timeout) {
            finish(
                &state_timeout,
                &runtime_timeout,
                &events_timeout,
                &request_timeout,
                ApprovalOutcome::Expired,
                false,
                Some(APPROVAL_EXPIRED.to_owned()),
            );
        }
    });
    let state_waiter = state.clone();
    let events_waiter = events.clone();
    tokio::spawn(async move {
        let Ok(outcome) = rx.await else {
            return;
        };
        match outcome {
            ApprovalOutcome::Once => run_once(state_waiter, events_waiter, event, executor).await,
            ApprovalOutcome::No => run_denied(state_waiter, events_waiter, event, executor).await,
            _ => {}
        }
    });
}
