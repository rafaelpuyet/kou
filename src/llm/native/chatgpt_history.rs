//! Neutral history to the raw items the client keeps as its own conversation.
use std::collections::HashSet;

use serde_json::{Value, json};

use super::client::NativeToolOutput;
use crate::llm::messages::{ChatMessage, ContentPart, FileData, UserContent};
use crate::llm::tool_output::ToolResultOutput;

const NO_RESULT: &str = "[no result: the call was interrupted]";

fn is_image_media(media_type: &str) -> bool {
    media_type == "image" || media_type.starts_with("image/")
}

fn valid_image_mime(media_type: &str) -> bool {
    media_type.strip_prefix("image/").is_some_and(|subtype| {
        !subtype.is_empty()
            && subtype.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'+' | b'-')
            })
    })
}

fn file_content_data(media_type: &str, data: &FileData) -> Value {
    let raw = data.base64.trim();
    let encoded = if raw.starts_with("data:") {
        raw.to_owned()
    } else {
        let b64 = raw
            .strip_prefix("data:")
            .and_then(|rest| rest.split_once(',').map(|(_, value)| value))
            .unwrap_or(raw);
        let kind = if valid_image_mime(media_type) {
            media_type
        } else {
            "image/png"
        };
        format!("data:{kind};base64,{b64}")
    };
    json!({ "type": "input_image", "image_url": encoded })
}

fn file_content_part(media_type: &str, filename: Option<&str>, data: &FileData) -> Value {
    if is_image_media(media_type) {
        return file_content_data(media_type, data);
    }
    let label = [filename.unwrap_or(""), media_type]
        .into_iter()
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>()
        .join(", ");
    json!({ "type": "input_text", "text": format!("[attached file not shown: {label}]") })
}

fn result_content(output: &ToolResultOutput) -> Vec<Value> {
    match output {
        ToolResultOutput::Text { value } | ToolResultOutput::ErrorText { value } => {
            vec![json!({ "type": "input_text", "text": value })]
        }
        ToolResultOutput::Json { value } | ToolResultOutput::ErrorJson { value } => {
            vec![
                json!({ "type": "input_text", "text": serde_json::to_string(value).unwrap_or_default() }),
            ]
        }
        ToolResultOutput::ExecutionDenied { reason } => vec![json!({
            "type": "input_text",
            "text": reason.clone().unwrap_or_else(|| "The call was denied.".to_owned()),
        })],
        ToolResultOutput::Content { value } => value
            .iter()
            .flat_map(|part| match part {
                ContentPart::Text { text } => {
                    vec![json!({ "type": "input_text", "text": text })]
                }
                ContentPart::File {
                    media_type,
                    filename,
                    data,
                } => vec![file_content_part(media_type, filename.as_deref(), data)],
                ContentPart::ImageUrl { image_url } => {
                    vec![json!({ "type": "input_image", "image_url": image_url.url })]
                }
            })
            .collect(),
    }
}

pub fn tool_answer(output: &NativeToolOutput) -> Value {
    let result = match output {
        NativeToolOutput::Text(value) => ToolResultOutput::Text {
            value: value.clone(),
        },
        NativeToolOutput::ErrorText(value) => ToolResultOutput::ErrorText {
            value: value.clone(),
        },
        NativeToolOutput::Json(value) => ToolResultOutput::Json {
            value: value.clone(),
        },
        NativeToolOutput::ErrorJson(value) => ToolResultOutput::ErrorJson {
            value: value.clone(),
        },
        NativeToolOutput::ExecutionDenied(reason) => ToolResultOutput::ExecutionDenied {
            reason: reason.clone(),
        },
        NativeToolOutput::Content(value) => ToolResultOutput::Content {
            value: value.clone(),
        },
    };
    let content_items: Vec<Value> = result_content(&result)
        .into_iter()
        .map(|part| {
            if part.get("type").and_then(Value::as_str) == Some("input_image") {
                json!({
                    "type": "inputImage",
                    "imageUrl": part.get("image_url").and_then(Value::as_str).unwrap_or(""),
                })
            } else {
                json!({
                    "type": "inputText",
                    "text": part.get("text").and_then(Value::as_str).unwrap_or(""),
                })
            }
        })
        .collect();
    json!({
        "success": !output.is_failure(),
        "contentItems": content_items,
    })
}

/// Every call keeps exactly one result behind it; a result without its call becomes a plain message.
pub fn history_items(messages: &[ChatMessage]) -> Vec<Value> {
    let mut items: Vec<Value> = Vec::new();
    let mut used: HashSet<String> = HashSet::new();
    let mut open: Vec<(String, String)> = Vec::new();

    fn id_for(id: &str, used: &mut HashSet<String>) -> String {
        let base: String = id.chars().take(60).collect();
        let mut unique = base.clone();
        let mut n = 2;
        while used.contains(&unique) {
            unique = format!("{base}_{n}");
            n += 1;
        }
        used.insert(unique.clone());
        unique
    }

    fn say(items: &mut Vec<Value>, role: &str, content: Vec<Value>) {
        if !content.is_empty() {
            items.push(json!({ "type": "message", "role": role, "content": content }));
        }
    }

    fn settle(items: &mut Vec<Value>, open: &mut Vec<(String, String)>) {
        for (_, id) in open.iter() {
            items.push(json!({
                "type": "function_call_output",
                "call_id": id,
                "output": [{ "type": "input_text", "text": NO_RESULT }]
            }));
        }
        open.clear();
    }

    fn result(
        items: &mut Vec<Value>,
        open: &mut Vec<(String, String)>,
        call_id: &str,
        tool_name: &str,
        output: Vec<Value>,
    ) {
        if let Some(index) = open.iter().position(|(id, _)| id == call_id) {
            let (_, id) = open.remove(index);
            items.push(json!({
                "type": "function_call_output",
                "call_id": id,
                "output": output
            }));
            return;
        }
        let mut content = vec![json!({
            "type": "input_text",
            "text": format!("[result of {tool_name}]")
        })];
        content.extend(output);
        say(items, "user", content);
    }

    for message in messages {
        match message {
            ChatMessage::System { .. } => {}
            ChatMessage::Tool {
                content,
                tool_call_id,
            } => {
                let output = ToolResultOutput::from_content(content);
                result(
                    &mut items,
                    &mut open,
                    tool_call_id,
                    "tool",
                    result_content(&output),
                );
            }
            ChatMessage::ToolResult {
                tool_call_id,
                tool_name,
                output,
                ..
            } => {
                result(
                    &mut items,
                    &mut open,
                    tool_call_id,
                    tool_name.as_deref().unwrap_or("tool"),
                    result_content(output),
                );
            }
            ChatMessage::User { content } => {
                settle(&mut items, &mut open);
                let parts: Vec<Value> = match content {
                    UserContent::Text(text) => {
                        if text.is_empty() {
                            Vec::new()
                        } else {
                            vec![json!({ "type": "input_text", "text": text })]
                        }
                    }
                    UserContent::Parts(parts) => parts
                        .iter()
                        .flat_map(|part| match part {
                            ContentPart::Text { text } if text.is_empty() => Vec::new(),
                            ContentPart::Text { text } => {
                                vec![json!({ "type": "input_text", "text": text })]
                            }
                            ContentPart::ImageUrl { image_url } => {
                                vec![json!({
                                    "type": "input_image",
                                    "image_url": image_url.url
                                })]
                            }
                            ContentPart::File {
                                media_type,
                                filename,
                                data,
                            } => {
                                vec![file_content_part(media_type, filename.as_deref(), data)]
                            }
                        })
                        .collect(),
                };
                say(&mut items, "user", parts);
            }
            ChatMessage::Assistant {
                content,
                tool_calls,
                ..
            } => {
                settle(&mut items, &mut open);
                for part in [content.as_deref().filter(|text| !text.is_empty())]
                    .into_iter()
                    .flatten()
                {
                    say(
                        &mut items,
                        "assistant",
                        vec![json!({ "type": "output_text", "text": part })],
                    );
                }
                for call in tool_calls.iter().flatten() {
                    if open.iter().any(|(id, _)| id == &call.id) {
                        continue;
                    }
                    let id = id_for(&call.id, &mut used);
                    open.push((call.id.clone(), id.clone()));
                    let arguments = if call.function.arguments.trim().is_empty() {
                        "{}".to_owned()
                    } else {
                        call.function.arguments.clone()
                    };
                    items.push(json!({
                        "type": "function_call",
                        "name": call.function.name,
                        "call_id": id,
                        "arguments": arguments
                    }));
                }
            }
        }
    }
    settle(&mut items, &mut open);
    items
}

/// The last message of the person starts the turn. After tool results the turn starts empty and goes on from them.
pub fn split_turn(mut items: Vec<Value>) -> (Vec<Value>, Vec<Value>) {
    let is_user_message = items.last().is_some_and(|last| {
        last.get("type").and_then(Value::as_str) == Some("message")
            && last.get("role").and_then(Value::as_str) == Some("user")
    });
    if !is_user_message {
        return (items, Vec::new());
    }
    let last = items.pop().expect("last item");
    let input = last
        .get("content")
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .map(|part| match part.get("type").and_then(Value::as_str) {
                    Some("input_image") => json!({
                        "type": "image",
                        "url": part.get("image_url").and_then(Value::as_str).unwrap_or("")
                    }),
                    _ => json!({
                        "type": "text",
                        "text": part.get("text").and_then(Value::as_str).unwrap_or(""),
                        "text_elements": []
                    }),
                })
                .collect()
        })
        .unwrap_or_default();
    (items, input)
}
