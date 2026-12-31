//! Re-executes an approved tool call restored from the push event store.
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use kou_protocol::ApprovalEvent;
use serde_json::{Value, json};

use crate::gateway::event_store::EventStore;
use crate::gateway::push::recovery::{RecoveredApproval, RecoveryExecutor, recovery_call};
use crate::gateway::turn::TurnRequest;
use crate::session::SessionStore;
use crate::tools::context::{GateContext, SavedToolCall, approval_context};
use crate::tools::policy::{ApprovalAnswer, Policy, record_audit};
use crate::tools::registry::{ToolError, ToolRegistry};
use crate::tools::run_scope::{ResumedApproval, RunScope, with_run_scope};
use crate::tools::schema_validate::valid_schema;
use crate::tools::send_message::{ValidDelivery, validate_delivery};

use super::gateway::GatewayBinding;

const MISSING_CALL: &str = "The saved approval is missing its tool call";
const SEND_MESSAGE: &str = "send_message";

fn send_message_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "kind": {"type": "string", "enum": ["message", "reply", "react"]},
            "replyTo": {"oneOf": [{"type": "string"}, {"type": "number"}]},
            "emoji": {"type": "string", "minLength": 1, "maxLength": 32},
            "bubbles": {
                "type": "array", "minItems": 1, "maxItems": 4,
                "items": {
                    "type": "object",
                    "properties": {
                        "text": {"type": "string", "minLength": 1, "maxLength": 8000},
                        "media": {"type": "array", "items": {"type": "string"}}
                    }
                }
            },
            "text": {"type": "string", "minLength": 1, "maxLength": 8000},
            "context": {"type": "string", "maxLength": 2000}
        },
        "required": ["kind"]
    })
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

pub struct AppRecoveryExecutor {
    registry: Arc<ToolRegistry>,
    policy: Policy,
    data_dir: PathBuf,
    binding: GatewayBinding,
}

impl AppRecoveryExecutor {
    pub fn new(registry: Arc<ToolRegistry>, policy: Policy, data_dir: PathBuf) -> Self {
        AppRecoveryExecutor {
            registry,
            policy,
            data_dir,
            binding: GatewayBinding::new(),
        }
    }

    pub fn with_binding(mut self, binding: GatewayBinding) -> Self {
        self.binding = binding;
        self
    }

    fn validate(&self, event: &ApprovalEvent) -> Result<SavedToolCall, String> {
        if event.tool.as_deref().is_none_or(str::is_empty) {
            return Err(MISSING_CALL.to_owned());
        }
        let recovery = event.recovery.as_ref().ok_or(MISSING_CALL)?;
        let call = recovery_call(recovery).ok_or(MISSING_CALL)?;
        if needs_live_context(event) {
            return Err("The tool context changed since the approval was requested".to_owned());
        }
        if call.name == SEND_MESSAGE {
            if !valid_schema(&send_message_schema(), &call.input) {
                return Err("Saved tool arguments are invalid for the current tool".to_owned());
            }
            return Ok(call);
        }
        let Some(tool) = self.registry.get(&call.name) else {
            return Err(format!("Tool \"{}\" is no longer available", call.name));
        };
        if !valid_schema(&tool.parameters(), &call.input) {
            return Err("Saved tool arguments are invalid for the current tool".to_owned());
        }
        Ok(call)
    }

    fn fallback_context(&self) -> String {
        approval_context(&GateContext::new(
            self.data_dir.clone(),
            self.policy.clone(),
        ))
    }

    fn stores(&self) -> Result<(Arc<EventStore>, Arc<SessionStore>), String> {
        let state = self.binding.state();
        let events = state
            .as_ref()
            .and_then(|state| state.events.clone())
            .or_else(|| self.binding.events());
        let events = match events {
            Some(events) => events,
            None => Arc::new(
                EventStore::open(&self.data_dir.join("push").join("queue.json"))
                    .map_err(|error| error.to_string())?,
            ),
        };
        let sessions = match state.as_ref().and_then(|state| state.sessions.clone()) {
            Some(sessions) => sessions,
            None => {
                let db =
                    crate::storage::open_db(&self.data_dir).map_err(|error| error.to_string())?;
                Arc::new(SessionStore::open(db))
            }
        };
        Ok((events, sessions))
    }

    async fn run_send_message(
        &self,
        call: &SavedToolCall,
        session_id: &str,
    ) -> Result<String, String> {
        if !valid_schema(&send_message_schema(), &call.input) {
            return Err("Saved tool arguments are invalid for the current tool".to_owned());
        }
        let validation = match validate_delivery(&call.input, &self.data_dir) {
            Ok(valid) => valid,
            Err(failure) => {
                let mut error = json!({"ok": false, "error": failure.reason});
                if let Some(index) = failure.index {
                    error["index"] = json!(index);
                }
                return Ok(error.to_string());
            }
        };
        let (events, sessions) = self.stores()?;
        let turn = TurnRequest {
            session_id: session_id.to_owned(),
            text: String::new(),
            user_message_id: 0,
            reply_to: None,
            todo: None,
            retry: false,
            name: Some("approval".to_owned()),
            resume: None,
            voice: None,
            events,
            sessions,
        };
        let result = match validation {
            ValidDelivery::Silent => json!({"ok": true, "delivered": false, "silent": true}),
            ValidDelivery::Emoji { emoji, reply_to } => {
                match crate::app::turn::reaction_event(&turn, reply_to, &emoji) {
                    Ok(_) => json!({"ok": true, "delivered": true}),
                    Err(_) => json!({
                        "ok": false,
                        "error": "The channel rejected the reaction or its target."
                    }),
                }
            }
            ValidDelivery::Bubbles { bubbles, reply_to } => {
                let failed = bubbles.iter().any(|bubble| {
                    crate::app::turn::message_event(&turn, &bubble.text, &bubble.media, reply_to)
                        .is_err()
                });
                if failed {
                    json!({"ok": false, "error": "The channel rejected the delivery."})
                } else {
                    json!({"ok": true, "delivered": true})
                }
            }
        };
        Ok(result.to_string())
    }
}

impl RecoveryExecutor for AppRecoveryExecutor {
    fn prepare(&self, event: &ApprovalEvent) -> Result<(), String> {
        self.validate(event).map(|_| ())
    }

    fn run<'a>(&'a self, request: RecoveredApproval) -> BoxFuture<'a, Result<String, String>> {
        Box::pin(async move {
            let call = request.call();
            let session_id = request
                .recovery_session_id()
                .unwrap_or(crate::app::config::CHAT_SESSION_ID)
                .to_owned();
            if call.name == SEND_MESSAGE {
                return self.run_send_message(&call, &session_id).await;
            }
            let Some(tool) = self.registry.get(&call.name) else {
                return Err(format!("Tool \"{}\" is no longer available", call.name));
            };
            if !valid_schema(&tool.parameters(), &call.input) {
                return Err("Saved tool arguments are invalid for the current tool".to_owned());
            }
            let context = request
                .context()
                .map(str::to_owned)
                .unwrap_or_else(|| self.fallback_context());
            let normalized = serde_json::to_value(&request.args).unwrap_or(Value::Null);
            let resumed = ResumedApproval {
                tool: request.tool.clone(),
                args: normalized,
                context,
                answer: ApprovalAnswer::Once,
                used: false,
            };
            let scope = RunScope {
                session_id: Some(session_id.clone()),
                chat_session_id: Some(session_id),
                tool_call: Some(call.clone()),
                resumed_approval: Some(Arc::new(Mutex::new(resumed))),
                ..RunScope::default()
            };
            let run = self
                .registry
                .run(&self.policy, None, &call.name, call.input);
            with_run_scope(scope, run)
                .await
                .map(|output| output.content)
                .map_err(|error: ToolError| error.to_string())
        })
    }

    fn deny<'a>(&'a self, request: RecoveredApproval) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let call = request.call();
            let tool = if request.tool.is_empty() {
                call.name
            } else {
                request.tool
            };
            let args = (!request.args.is_null()).then_some(&request.args);
            record_audit(
                &self.data_dir,
                &tool,
                "deny",
                Some("ask"),
                "denied by user",
                args,
            )
            .map_err(|error| error.to_string())
        })
    }
}
