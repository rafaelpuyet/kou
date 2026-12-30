use serde_json::{Value, json};

use super::super::client::{NativeToolOutput, NativeToolResult};
use super::Held;
use crate::llm::messages::{ChatMessage, ToolDefinition};
pub(super) fn input_of(arguments: &str) -> Value {
    if arguments.trim().is_empty() {
        return json!({});
    }
    serde_json::from_str(arguments).unwrap_or_else(|_| Value::String(arguments.to_owned()))
}

pub(super) fn output_of(content: &str) -> NativeToolOutput {
    if content.trim_start().starts_with("error:") {
        NativeToolOutput::ErrorText(content.to_owned())
    } else {
        NativeToolOutput::Text(content.to_owned())
    }
}

/// The results the client waits for, when this request is exactly its next step.
pub(super) fn results_for(
    held: &Held,
    prompt: &[ChatMessage],
    tools: &[ToolDefinition],
) -> Option<Vec<NativeToolResult>> {
    if held.tools != tools {
        return None;
    }
    let length = held.prompt.len();
    if prompt.len() < length + 1 || prompt[..length] != held.prompt[..] {
        return None;
    }
    let rest = &prompt[length..];
    let ChatMessage::Assistant { tool_calls, .. } = &rest[0] else {
        return None;
    };
    let Some(calls) = tool_calls else {
        return None;
    };
    if calls.len() != held.said.calls.len() {
        return None;
    }
    for call in &held.said.calls {
        let same = calls.iter().any(|actual| {
            actual.id == call.id
                && actual.function.name == call.function.name
                && input_of(&actual.function.arguments) == input_of(&call.function.arguments)
        });
        if !same {
            return None;
        }
    }
    let mut results = Vec::new();
    for message in &rest[1..] {
        let (tool_call_id, output) = match message {
            ChatMessage::Tool {
                content,
                tool_call_id,
            } => (tool_call_id.clone(), output_of(content)),
            ChatMessage::ToolResult {
                tool_call_id,
                output,
                ..
            } => (
                tool_call_id.clone(),
                NativeToolOutput::from_tool_output(output),
            ),
            _ => return None,
        };
        results.push(NativeToolResult {
            id: tool_call_id,
            output,
        });
    }
    if results.len() != held.said.calls.len() {
        return None;
    }
    let all = held
        .said
        .calls
        .iter()
        .all(|call| results.iter().any(|result| result.id == call.id));
    all.then_some(results)
}

pub(super) struct Added {
    results: Vec<NativeToolResult>,
    messages: Vec<ChatMessage>,
}

/// What the client has not seen yet, when the request is exactly its conversation and new messages.
pub(super) fn new_in(prompt: &[ChatMessage], held: &Held, last: bool) -> Option<Added> {
    let length = held.prompt.len();
    if prompt.len() < length || prompt[..length] != held.prompt[..] {
        return None;
    }
    let tail = &prompt[length..];
    let mut split = tail.len();
    while split > 0 && matches!(tail[split - 1], ChatMessage::User { .. }) {
        split -= 1;
    }
    if split == tail.len() {
        return None;
    }
    let messages = tail[split..].to_vec();
    let between = &tail[..split];
    if between.is_empty() && (last || held.cut) {
        let value = if held.cut {
            "[interrupted: it is not known whether this finished]"
        } else {
            "[the turn ended here]"
        };
        let results = held
            .said
            .calls
            .iter()
            .map(|call| NativeToolResult {
                id: call.id.clone(),
                output: NativeToolOutput::Text(value.to_owned()),
            })
            .collect();
        return Some(Added { results, messages });
    }
    let Some(ChatMessage::Assistant {
        content,
        tool_calls,
        ..
    }) = between.first()
    else {
        return None;
    };
    let text = content.clone().unwrap_or_default();
    if text.trim() != held.said.text.trim() {
        return None;
    }
    let calls: Vec<(String, String, Value)> = tool_calls
        .iter()
        .flatten()
        .map(|call| {
            (
                call.id.clone(),
                call.function.name.clone(),
                input_of(&call.function.arguments),
            )
        })
        .collect();
    let expected: Vec<(String, String, Value)> = held
        .said
        .calls
        .iter()
        .map(|call| {
            (
                call.id.clone(),
                call.function.name.clone(),
                input_of(&call.function.arguments),
            )
        })
        .collect();
    if calls != expected {
        return None;
    }
    let mut results = Vec::new();
    for message in &between[1..] {
        let (tool_call_id, output) = match message {
            ChatMessage::Tool {
                content,
                tool_call_id,
            } => (tool_call_id.clone(), output_of(content)),
            ChatMessage::ToolResult {
                tool_call_id,
                output,
                ..
            } => (
                tool_call_id.clone(),
                NativeToolOutput::from_tool_output(output),
            ),
            _ => return None,
        };
        results.push(NativeToolResult {
            id: tool_call_id,
            output,
        });
    }
    if results.len() != calls.len()
        || !held
            .said
            .calls
            .iter()
            .all(|call| results.iter().any(|result| result.id == call.id))
    {
        return None;
    }
    Some(Added { results, messages })
}

/// True once the client is on its way with what is new.
pub(super) fn resume_held(held: &Held, prompt: &[ChatMessage], last: bool) -> bool {
    let Some(added) = new_in(prompt, held, last) else {
        return false;
    };
    held.session.can_resume() && held.session.resume(added.messages, added.results)
}
