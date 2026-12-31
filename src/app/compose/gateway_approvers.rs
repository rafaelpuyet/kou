//! Gateway-backed approval, pre-approval and clarification adapters.
use std::sync::Arc;

use futures_util::future::BoxFuture;
use kou_protocol::QuestionGroup;
use serde_json::{Map, Value, json};

use crate::app::turn::QuestionAsker;
use crate::gateway::push::approvals::{
    ApprovalOutcome, ApprovalRequest as GatewayApprovalRequest, ApprovalStart, finish,
    request_approval_with_vault,
};
use crate::gateway::push::questions::{AskQuestion as GatewayAskQuestion, ask as ask_question};
use crate::gateway::router::GatewayState;
use crate::gateway::turn::TurnRequest;
use crate::tools::{ApprovalAnswer, PreApprovalRequest, PreApprover, current_run_scope};

use super::gateway::GatewayBinding;

struct CheckpointArmer(Option<Arc<dyn Fn() + Send + Sync>>);

impl Drop for CheckpointArmer {
    fn drop(&mut self) {
        if let Some(arm) = &self.0 {
            arm();
        }
    }
}

fn disarm_checkpoint() -> CheckpointArmer {
    let scope = current_run_scope();
    if let Some(disarm) = scope
        .as_ref()
        .and_then(|scope| scope.checkpoint_disarm.clone())
    {
        disarm();
    }
    CheckpointArmer(scope.and_then(|scope| scope.checkpoint_arm))
}

fn cancel_of_scope() -> Option<crate::util::cancel::TurnCancellation> {
    current_run_scope().and_then(|scope| scope.cancel)
}

struct ApprovalAwaiter {
    task: Option<tokio::task::JoinHandle<()>>,
    cancel: Option<crate::util::cancel::TurnCancellation>,
}

impl Drop for ApprovalAwaiter {
    fn drop(&mut self) {
        if let Some(task) = self.task.take()
            && !self
                .cancel
                .as_ref()
                .is_some_and(crate::util::cancel::TurnCancellation::is_cancelled)
        {
            task.abort();
        }
    }
}

fn watch_approval_cancel(
    state: Arc<GatewayState>,
    request_id: &str,
    cancel: Option<crate::util::cancel::TurnCancellation>,
) -> ApprovalAwaiter {
    let Some(cancel) = cancel else {
        return ApprovalAwaiter {
            task: None,
            cancel: None,
        };
    };
    let watched = cancel.clone();
    let request_id = request_id.to_owned();
    let task = tokio::spawn(async move {
        let other = watched.clone();
        watched.cancelled().await;
        interrupt_approval(&state, &request_id, other.is_shutdown());
    });
    ApprovalAwaiter {
        task: Some(task),
        cancel: Some(cancel),
    }
}

fn approval_recovery_value(recovery: Option<&crate::tools::ApprovalRecovery>) -> Option<Value> {
    let recovery = recovery?;
    let mut payload = Map::new();
    payload.insert(
        "call".to_owned(),
        json!({"name": recovery.call.name, "input": recovery.call.input}),
    );
    if let Some(session_id) = &recovery.session_id {
        payload.insert("sessionId".to_owned(), Value::String(session_id.clone()));
    }
    payload.insert(
        "context".to_owned(),
        Value::String(recovery.context.clone()),
    );
    Some(Value::Object(payload))
}

fn interrupt_approval(state: &Arc<GatewayState>, request_id: &str, preserve: bool) {
    let runtime = state.push_runtime();
    if let Some(events) = state.events.clone() {
        finish(
            state,
            &runtime,
            &events,
            request_id,
            ApprovalOutcome::Interrupted,
            preserve,
            None,
        );
    }
}

fn parse_questions(input: &Value) -> Result<GatewayAskQuestion, String> {
    let items = input
        .get("questions")
        .and_then(Value::as_array)
        .ok_or_else(|| "questions must be an array".to_owned())?;
    if items.is_empty() || items.len() > 5 {
        return Err("questions must hold 1 to 5 entries".to_owned());
    }
    let mut groups = Vec::with_capacity(items.len());
    for item in items {
        let question = item
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .ok_or_else(|| "question must be a string".to_owned())?
            .to_owned();
        let options = item
            .get("options")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .filter(|values| !values.is_empty());
        groups.push(QuestionGroup { question, options });
    }
    let first = &groups[0];
    Ok(GatewayAskQuestion {
        question: first.question.clone(),
        options: first.options.clone(),
        questions: (groups.len() > 1).then_some(groups),
    })
}

pub(super) struct GatewayPreApprover {
    pub(super) binding: GatewayBinding,
}

impl PreApprover for GatewayPreApprover {
    fn ask<'a>(&'a self, request: &'a PreApprovalRequest) -> BoxFuture<'a, ApprovalAnswer> {
        let binding = self.binding.clone();
        let tool = request.tool.clone();
        let reason = request.reason.clone();
        let args = request.args.clone();
        let shown = request.shown.clone();
        let recovery = approval_recovery_value(request.recovery.as_ref());
        let reason_code = request.reason_code;
        let reason_params = request.reason_params.clone();
        let about = request.about.clone();
        let vault = request.vault.clone();
        Box::pin(async move {
            let Some(state) = binding.state() else {
                return ApprovalAnswer::Unavailable;
            };
            let gateway_request = GatewayApprovalRequest {
                tool,
                reason,
                args: Some(args),
                shown,
                recovery,
                reason_code,
                reason_params,
                about: about.map(|about| crate::gateway::push::approvals::ApprovalAbout {
                    name: about.name,
                    description: about.description,
                }),
                timeout_ms: None,
            };
            let cancel = cancel_of_scope();
            if cancel
                .as_ref()
                .is_some_and(crate::util::cancel::TurnCancellation::is_cancelled)
            {
                return ApprovalAnswer::Interrupted;
            }
            let handle = match request_approval_with_vault(&state, gateway_request, vault, None) {
                Ok(ApprovalStart::Automatic) => return ApprovalAnswer::Once,
                Ok(ApprovalStart::Pending(handle)) => *handle,
                Err(_) => return ApprovalAnswer::Unavailable,
            };
            let _armed = disarm_checkpoint();
            let _watcher = watch_approval_cancel(state.clone(), &handle.event.request_id, cancel);
            match handle.answer.await {
                Ok(ApprovalOutcome::Once | ApprovalOutcome::Always) => ApprovalAnswer::Once,
                Ok(ApprovalOutcome::No) => ApprovalAnswer::No,
                Ok(ApprovalOutcome::Expired) => ApprovalAnswer::Expired,
                Ok(ApprovalOutcome::Unavailable) => ApprovalAnswer::Unavailable,
                Ok(ApprovalOutcome::Interrupted) => ApprovalAnswer::Interrupted,
                Err(_) => ApprovalAnswer::Unavailable,
            }
        })
    }
}

pub(super) struct GatewayQuestioner {
    pub(super) binding: GatewayBinding,
}

impl QuestionAsker for GatewayQuestioner {
    fn ask<'a>(
        &'a self,
        turn: &'a TurnRequest,
        input: &'a Value,
    ) -> BoxFuture<'a, Result<String, String>> {
        let binding = self.binding.clone();
        let session_id = turn.session_id.clone();
        let request = input.clone();
        Box::pin(async move {
            let state: Arc<GatewayState> = binding
                .state()
                .ok_or_else(|| "the gateway is not available".to_owned())?;
            let question = parse_questions(&request)?;
            let payload = serde_json::to_value(&question)
                .map_err(|error| format!("clarify failed: {error}"))?;
            let outcome = ask_question(&state, question, Some(&session_id))
                .map_err(|error| format!("clarify failed: {error}"))?;
            let mut object = payload.as_object().cloned().unwrap_or_default();
            object.insert(
                "status".to_owned(),
                Value::String(outcome.status.to_owned()),
            );
            object.insert("id".to_owned(), Value::Number(outcome.id.into()));
            Ok(Value::Object(object).to_string())
        })
    }
}
