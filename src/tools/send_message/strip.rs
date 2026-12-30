//! Keeps the silence token out of the conversation: it is a delivery contract, not a message.
use serde_json::Value;

use super::is_silent_text;
use crate::llm::stored::stored_text;
use crate::session::{TranscriptMessage, TranscriptRole};

fn parse_generated(raw: Option<&str>) -> Option<Value> {
    serde_json::from_str::<Value>(raw?)
        .ok()
        .filter(Value::is_object)
}

fn text_of<'a>(part: &'a Value, name: &str) -> &'a str {
    part.get(name).and_then(Value::as_str).unwrap_or("")
}

fn output_is_silent(output: Option<&Value>) -> bool {
    output.is_some_and(|output| {
        let value = output.get("value").filter(|value| value.is_object());
        value.unwrap_or(output).get("silent") == Some(&Value::Bool(true))
    })
}

fn parts_of(parsed: &Value) -> &[Value] {
    parsed
        .get("content")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
}

/// Removes the silence token and its `send_message` call from a stored batch; other work survives.
pub fn strip_silent_messages(messages: &[TranscriptMessage]) -> Vec<TranscriptMessage> {
    let parsed: Vec<Option<Value>> = messages
        .iter()
        .map(|message| parse_generated(message.raw.as_deref()))
        .collect();
    let silent: Vec<&str> = parsed
        .iter()
        .flatten()
        .flat_map(parts_of)
        .filter(|part| {
            text_of(part, "type") == "tool-result"
                && text_of(part, "toolName") == "send_message"
                && output_is_silent(part.get("output"))
        })
        .map(|part| text_of(part, "toolCallId"))
        .filter(|id| !id.is_empty())
        .collect();
    let mut out = Vec::new();
    for (message, parsed) in messages.iter().zip(&parsed) {
        let parts = parsed.as_ref().map(parts_of).unwrap_or_default();
        let kind = match message.role {
            TranscriptRole::Assistant => "tool-call",
            TranscriptRole::Tool => "tool-result",
            _ => "",
        };
        if message.role == TranscriptRole::Assistant
            && !parts.iter().any(|part| text_of(part, "type") == kind)
        {
            let text = parsed
                .as_ref()
                .map_or_else(|| message.content.clone(), stored_text);
            if !is_silent_text(&text) {
                out.push(message.clone());
            }
            continue;
        }
        let kept: Vec<Value> = parts
            .iter()
            .filter(|part| {
                text_of(part, "type") != kind || !silent.contains(&text_of(part, "toolCallId"))
            })
            .cloned()
            .collect();
        if kind.is_empty() || kept.len() == parts.len() {
            out.push(message.clone());
        } else if !kept.is_empty()
            && let Some(mut rebuilt) = parsed.clone()
        {
            rebuilt["content"] = Value::Array(kept);
            out.push(TranscriptMessage {
                content: stored_text(&rebuilt),
                raw: Some(rebuilt.to_string()),
                ..message.clone()
            });
        }
    }
    out
}
