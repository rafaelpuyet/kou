//! The `call` tool: starts a voice call through an injected call starter.
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::context::{GateContext, gated_value};
use super::registry::{Tool, ToolError, ToolOutput};
use super::run_scope::current_run_scope;
pub use crate::gateway::call::call_mode::{CALL_STARTED, CLARIFY_IN_CALL};
use crate::gateway::call::channel::VoiceChannel;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallOutcome {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub answered: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruction: Option<String>,
}

pub trait StartCall: Send + Sync {
    fn start<'a>(
        &'a self,
        reason: &'a str,
        context: Option<&'a str>,
        initiator: &'a str,
        chat_session_id: Option<&'a str>,
        owner: Option<Arc<VoiceChannel>>,
    ) -> BoxFuture<'a, Result<CallOutcome, String>>;
}

/// The run is not idle while the phone rings.
struct CallWait(Option<Arc<dyn Fn(bool) + Send + Sync>>);

impl CallWait {
    fn start(waiting: Option<Arc<dyn Fn(bool) + Send + Sync>>) -> Self {
        if let Some(waiting) = &waiting {
            waiting(true);
        }
        CallWait(waiting)
    }
}

impl Drop for CallWait {
    fn drop(&mut self) {
        if let Some(waiting) = &self.0 {
            waiting(false);
        }
    }
}

pub struct CallTool {
    pub gate: GateContext,
    pub start: Arc<dyn StartCall>,
}

impl CallTool {
    pub fn new(gate: GateContext, start: Arc<dyn StartCall>) -> Self {
        CallTool { gate, start }
    }
}

impl Tool for CallTool {
    fn name(&self) -> &str {
        "call"
    }

    fn description(&self) -> String {
        "Starts a voice call to the user inside the app. All devices ring; the first to answer keeps the call. If no answer within 30s, returns { answered: false } and the agent proceeds with other tools. Use it when the user asks for a call, or for real urgency: the reason must justify interrupting them. Workers may call only when the situation cannot wait for the base agent. Answering opens voice in your current session. Speak first via send_message, which ends this turn. Speech starts a new turn. Hangup leaves your work running. Do not call again just because the channel closed."
            .to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "reason": {"type": "string", "minLength": 1, "maxLength": 500},
                "context": {"type": "string", "maxLength": 2000}
            },
            "required": ["reason"]
        })
    }

    fn gates_itself(&self) -> bool {
        true
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let invalid = json!({"answered": false, "reason": "A call needs a reason."});
            let Some(object) = args.as_object() else {
                return Ok(ToolOutput::text(invalid.to_string()));
            };
            let reason = object
                .get("reason")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|reason| !reason.is_empty() && reason.chars().count() <= 500);
            let context = match object.get("context") {
                None | Some(Value::Null) => Some(None),
                Some(Value::String(text)) if text.chars().count() <= 2000 => {
                    Some(Some(text.as_str()))
                }
                Some(_) => None,
            };
            let (Some(reason), Some(context)) = (reason, context) else {
                return Ok(ToolOutput::text(invalid.to_string()));
            };
            let scope = current_run_scope();
            let voice = scope.as_ref().and_then(|scope| scope.voice.clone());
            let in_call = voice.as_ref().is_some_and(|voice| voice.connected())
                || scope
                    .as_ref()
                    .and_then(|scope| scope.session_id.as_deref())
                    .is_some_and(|id| id.starts_with("call-"));
            let refused = if voice.as_ref().is_some_and(|voice| voice.closed()) {
                Some("The call just ended. Continue in the chat.")
            } else {
                in_call.then_some("An in-app call is already open.")
            };
            if let Some(reason) = refused {
                let value = json!({"answered": false, "reason": reason});
                return Ok(ToolOutput::text(value.to_string()));
            }
            let waiting = scope.as_ref().and_then(|scope| scope.call_waiting.clone());
            let initiator = scope
                .as_ref()
                .and_then(|scope| scope.routine_name.clone())
                .unwrap_or_else(|| {
                    if scope
                        .as_ref()
                        .is_some_and(|scope| scope.worker || scope.non_interactive)
                    {
                        "worker".to_owned()
                    } else {
                        "agent".to_owned()
                    }
                });
            let chat_session = scope
                .as_ref()
                .and_then(|scope| scope.chat_session_id.clone());
            let start = self.start.clone();
            let value = gated_value("call", &self.gate, &args, || async move {
                let _waiting = CallWait::start(waiting);
                let invite = start.start(
                    reason,
                    context,
                    &initiator,
                    chat_session.as_deref(),
                    voice.clone(),
                );
                let answered = async {
                    match &voice {
                        Some(voice) => voice.wait_for_answer().await,
                        None => std::future::pending().await,
                    }
                };
                let outcome = tokio::select! {
                    outcome = invite => outcome.map_err(ToolError::Failed)?,
                    _ = answered => CallOutcome {
                        id: voice.as_ref().and_then(|voice| voice.call_id()),
                        answered: true,
                        reason: None,
                        channel: Some("voice".to_owned()),
                        instruction: Some(format!(
                            "The person answered. Speak first now: say why you called. {CALL_STARTED}"
                        )),
                    },
                };
                serde_json::to_value(outcome).map_err(|error| ToolError::Failed(error.to_string()))
            })
            .await?;
            Ok(ToolOutput::text(value.to_string()))
        })
    }
}
