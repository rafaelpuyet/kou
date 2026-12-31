//! Resuming an interrupted model run: appended calls without a recorded result are closed as
//! uncertain instead of being repeated blindly.
use serde_json::Value;

use super::messages::{ChatMessage, ToolCall, ToolFunction};
use super::tool_output::ToolResultOutput;

pub const UNCERTAIN_TOOL_NOTE: &str = "The run was interrupted. Check the uncertain tool's effects \
before deciding what to do; do not assume it failed or repeat it blindly.";

#[derive(Debug, Clone, PartialEq)]
pub struct SavedCall {
    pub id: String,
    pub name: String,
    pub input: Value,
    pub result: Option<Value>,
    pub error: Option<String>,
}

fn arguments_of(input: &Value) -> String {
    match input {
        Value::String(text) if serde_json::from_str::<Value>(text).is_ok() => text.clone(),
        other => serde_json::to_string(other).unwrap_or_else(|_| "{}".to_owned()),
    }
}

fn result_output(call: &SavedCall) -> ToolResultOutput {
    if let Some(error) = &call.error {
        return ToolResultOutput::ErrorText {
            value: format!(
                "Tool reported an error: {error}. Its effects may be incomplete or unknown."
            ),
        };
    }
    let Some(result) = &call.result else {
        let value = if call.name == "send_message" {
            "The process stopped before this tool's outcome was recorded. A message may or may \
             not have been delivered; do not resend it blindly."
                .to_owned()
        } else {
            "The process stopped before this tool's outcome was recorded. Its effect is unknown."
                .to_owned()
        };
        return ToolResultOutput::ErrorText { value };
    };
    match result {
        Value::String(value) => ToolResultOutput::Text {
            value: value.clone(),
        },
        other => ToolResultOutput::Json {
            value: other.clone(),
        },
    }
}

/// The saved request plus the unanswered calls closed with an uncertain outcome note.
pub fn resume_messages(base: &[ChatMessage], calls: &[SavedCall]) -> Vec<ChatMessage> {
    let mut messages = base.to_vec();
    if calls.is_empty() {
        return messages;
    }
    let tool_calls: Vec<ToolCall> = calls
        .iter()
        .map(|call| ToolCall {
            id: call.id.clone(),
            kind: "function".to_owned(),
            function: ToolFunction {
                name: call.name.clone(),
                arguments: arguments_of(&call.input),
            },
        })
        .collect();
    messages.push(ChatMessage::Assistant {
        content: None,
        tool_calls: Some(tool_calls.clone()),
        reasoning_content: None,
    });
    for (call, tool_call) in calls.iter().zip(&tool_calls) {
        messages.push(ChatMessage::ToolResult {
            content: result_output(call).output_text(),
            tool_call_id: call.id.clone(),
            tool_name: Some(tool_call.function.name.clone()),
            output: result_output(call),
        });
    }
    if calls.iter().any(|call| call.result.is_none()) {
        messages.push(ChatMessage::user(UNCERTAIN_TOOL_NOTE));
    }
    messages
}
