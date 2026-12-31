//! The JSON a conversation keeps of each message: assistant and tool rows are lists of typed
//! parts. Every published version reads and writes this shape, so it never changes.
use serde_json::{Map, Value, json};

use super::messages::{ChatMessage, ToolCall, ToolFunction};
use super::tool_output::ToolResultOutput;

pub fn stored_value(message: &ChatMessage) -> Value {
    match message {
        ChatMessage::Assistant {
            content,
            tool_calls,
            reasoning_content,
        } => {
            let mut parts = Vec::new();
            if let Some(text) = reasoning_content.as_ref().filter(|text| !text.is_empty()) {
                parts.push(json!({"type": "reasoning", "text": text}));
            }
            if let Some(text) = content.as_ref().filter(|text| !text.is_empty()) {
                parts.push(json!({"type": "text", "text": text}));
            }
            for call in tool_calls.iter().flatten() {
                parts.push(json!({
                    "type": "tool-call",
                    "toolCallId": call.id,
                    "toolName": call.function.name,
                    "input": input_of(&call.function.arguments),
                }));
            }
            json!({"role": "assistant", "content": parts})
        }
        ChatMessage::Tool {
            content,
            tool_call_id,
        } => tool_row(tool_call_id, "", &ToolResultOutput::from_content(content)),
        ChatMessage::ToolResult {
            tool_call_id,
            tool_name,
            output,
            ..
        } => tool_row(tool_call_id, tool_name.as_deref().unwrap_or(""), output),
        other => serde_json::to_value(other).unwrap_or(Value::Null),
    }
}

fn input_of(arguments: &str) -> Value {
    if arguments.trim().is_empty() {
        return json!({});
    }
    serde_json::from_str(arguments).unwrap_or_else(|_| Value::String(arguments.to_owned()))
}

fn tool_row(id: &str, name: &str, output: &ToolResultOutput) -> Value {
    json!({"role": "tool", "content": [{
        "type": "tool-result",
        "toolCallId": id,
        "toolName": name,
        "output": output,
    }]})
}

/// Reads a stored message back. A tool row holds every result of its step, so it can yield
/// several messages; `None` when it is not in the stored shape.
pub fn stored_messages(value: &Value) -> Option<Vec<ChatMessage>> {
    let content = value.get("content")?;
    match (value.get("role")?.as_str()?, content) {
        ("assistant", Value::String(text)) => Some(vec![assistant(Some(text.clone()), None, None)]),
        ("assistant", Value::Array(parts)) => Some(vec![assistant_parts(parts)]),
        ("tool", Value::Array(parts)) => Some(parts.iter().filter_map(tool_result).collect()),
        ("user" | "system", _) => serde_json::from_value(value.clone())
            .ok()
            .map(|message| vec![message]),
        _ => None,
    }
}

fn assistant(
    content: Option<String>,
    tool_calls: Option<Vec<ToolCall>>,
    reasoning_content: Option<String>,
) -> ChatMessage {
    ChatMessage::Assistant {
        content,
        tool_calls,
        reasoning_content,
    }
}

fn assistant_parts(parts: &[Value]) -> ChatMessage {
    let (mut text, mut reasoning, mut calls) = (String::new(), String::new(), Vec::new());
    for part in parts {
        let field = |name: &str| part.get(name).and_then(Value::as_str).unwrap_or("");
        match field("type") {
            "text" => text.push_str(field("text")),
            "reasoning" => reasoning.push_str(field("text")),
            "tool-call" => calls.push(ToolCall {
                id: field("toolCallId").to_owned(),
                kind: "function".to_owned(),
                function: ToolFunction {
                    name: field("toolName").to_owned(),
                    arguments: match part.get("input") {
                        Some(Value::String(raw)) => raw.clone(),
                        Some(input) => input.to_string(),
                        None => "{}".to_owned(),
                    },
                },
            }),
            _ => {}
        }
    }
    let filled = |text: String| (!text.is_empty()).then_some(text);
    assistant(
        filled(text),
        (!calls.is_empty()).then_some(calls),
        filled(reasoning),
    )
}

fn tool_result(part: &Value) -> Option<ChatMessage> {
    let output = part.get("output")?;
    let output = serde_json::from_value(output.clone()).unwrap_or_else(|_| match output {
        Value::String(text) => ToolResultOutput::from_content(text),
        other => ToolResultOutput::Json {
            value: other.clone(),
        },
    });
    Some(ChatMessage::ToolResult {
        content: output.output_text(),
        tool_call_id: part.get("toolCallId")?.as_str()?.to_owned(),
        tool_name: part
            .get("toolName")
            .and_then(Value::as_str)
            .map(str::to_owned),
        output,
    })
}

/// The searchable text of a stored message.
pub fn stored_text(message: &Value) -> String {
    match message.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(Value::as_object)
            .filter_map(part_text)
            .collect::<Vec<_>>()
            .join(" "),
        _ => String::new(),
    }
}

fn part_text(part: &Map<String, Value>) -> Option<String> {
    match part.get("type")?.as_str()? {
        "text" => part.get("text")?.as_str().map(str::to_owned),
        "tool-call" => Some(format!(
            "[tool:{}]",
            part.get("toolName").and_then(Value::as_str).unwrap_or("?")
        )),
        "tool-result" => Some(match part.get("output") {
            Some(Value::String(text)) => text.clone(),
            Some(output) => match output.get("value").and_then(Value::as_array) {
                Some(items) if output["type"] == "content" => items
                    .iter()
                    .filter_map(Value::as_object)
                    .map(|item| match item.get("type").and_then(Value::as_str) {
                        Some("text") if item.get("text").is_some_and(Value::is_string) => {
                            item["text"].as_str().unwrap_or_default().to_owned()
                        }
                        kind => format!("[{}]", kind.unwrap_or("media")),
                    })
                    .filter(|text| !text.is_empty())
                    .collect::<Vec<_>>()
                    .join(" "),
                _ => output.to_string(),
            },
            None => "\"\"".to_owned(),
        }),
        _ => None,
    }
}
