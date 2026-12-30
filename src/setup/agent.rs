//! The first-run conversation: its prompt, the proposal tool and the injectable generator.
use std::time::Duration;

use futures_util::future::BoxFuture;
use kou_protocol::{SetupProposal, SetupSession};
use serde_json::{Value, json};

use crate::llm::messages::{ChatMessage, ToolCall, ToolDefinition};

pub const PROPOSE_SESSIONS_TOOL: &str = "propose_sessions";
pub const REPLY_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_SESSIONS: usize = 8;

pub const SETUP_SYSTEM_PROMPT: &str = r#"You are Kou, a personal agent, talking for the first time with the person who just installed you. The app has already greeted them and asked what they want you for. This conversation has one purpose: agreeing on the chat sessions they start with. Afterwards they keep talking with you there.

A session is a chat about one subject that stays separate from the others. All of them share the same memory, skills and tools, so a session is worth having when its conversation would get in the way of another one, not to classify every area of a person's life or business. Starting small works best: one session for each subject they are really going to use now, which is usually one and sometimes two. When someone asks for more, or for other names, that is their decision and you follow it.

As soon as you know enough for a sensible start, call propose_sessions; what they already said is often enough, and one short question is better than a questionnaire. The app shows the proposal under your message with a button to accept it, and accepting is what creates the sessions, so speak of them as a proposal and, when they agree, point them to that button. Call it again with the complete list whenever something changes. Give each session a short, natural name and a context with everything useful they told you about that subject, written so that it can continue there without asking again. Include only what they said.

Together with the proposal, explain in a sentence or two why it starts that way. Write in the person's language, warm, brief and in plain words, for someone who may not be technical. Routines, integrations and other settings come later, inside the sessions: if they mention one, keep it in the context of the session it belongs to."#;

#[derive(Debug, Clone, PartialEq)]
pub struct SetupGenerationRequest {
    pub system: String,
    pub messages: Vec<ChatMessage>,
    pub tools: Vec<ToolDefinition>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SetupGenerationResult {
    pub text: String,
    pub tool_calls: Vec<ToolCall>,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct SetupAgentError(pub String);

impl SetupAgentError {
    pub fn new(message: impl Into<String>) -> Self {
        SetupAgentError(message.into())
    }
}

/// Generates one reply of the setup conversation, including any `propose_sessions` call.
pub trait SetupAgent: Send + Sync {
    fn generate<'a>(
        &'a self,
        request: SetupGenerationRequest,
    ) -> BoxFuture<'a, Result<SetupGenerationResult, SetupAgentError>>;
}

pub fn propose_sessions_tool() -> ToolDefinition {
    ToolDefinition::function(
        PROPOSE_SESSIONS_TOOL,
        Some("Shows the person the sessions you propose to start with.".to_owned()),
        json!({
            "type": "object",
            "properties": {
                "reason": {
                    "type": "string",
                    "description": "Why these sessions, in one or two sentences for the person"
                },
                "sessions": {
                    "type": "array",
                    "description": "The complete proposal, replacing any earlier one",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": {
                                "type": "string",
                                "description": "Short name, 60 characters at most"
                            },
                            "context": {
                                "type": "string",
                                "description": "What this session has to know from the start"
                            }
                        },
                        "required": ["name", "context"]
                    }
                }
            },
            "required": ["reason", "sessions"]
        }),
    )
}

pub(crate) fn proposal_from_tool_calls(calls: &[ToolCall]) -> Option<SetupProposal> {
    let call = calls
        .iter()
        .rev()
        .find(|call| call.function.name == PROPOSE_SESSIONS_TOOL)?;
    let input: Value = serde_json::from_str(&call.function.arguments).ok()?;
    proposal_from_value(&input)
}

fn proposal_from_value(input: &Value) -> Option<SetupProposal> {
    let reason = input.get("reason")?.as_str()?.trim().to_owned();
    let raw_sessions = input.get("sessions")?.as_array()?;
    let mut sessions = Vec::new();
    for raw in raw_sessions {
        let item = raw.as_object()?;
        let name = item.get("name")?.as_str()?.trim().to_owned();
        let context = item.get("context")?.as_str()?.trim().to_owned();
        let session = SetupSession {
            name,
            context: Some(context),
        };
        if session.is_valid() {
            sessions.push(session);
        }
    }
    sessions.truncate(MAX_SESSIONS);
    if sessions.is_empty() {
        return None;
    }
    Some(SetupProposal { reason, sessions })
}
