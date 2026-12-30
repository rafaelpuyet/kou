//! File and output blocks for official clients: Claude, Antigravity and Grok share them.
use base64::Engine as _;
use serde_json::{Value, json};

use super::claude_history::text;
use super::client::NativeToolOutput;
use crate::llm::messages::{ContentPart, FileData};
use crate::llm::tool_output::ToolResultOutput;

const IMAGE_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const IMAGE_MARKS: [(&str, &str); 4] = [
    ("iVBORw0KGgo", "image/png"),
    ("/9j/", "image/jpeg"),
    ("R0lGOD", "image/gif"),
    ("UklGR", "image/webp"),
];
pub(super) const CONTINUE: &str = "Continue from the results above.";

fn decode_data_url(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(";base64,")?;
    let media = meta.trim().to_ascii_lowercase();
    if !media.starts_with("image") || data.trim().is_empty() {
        return None;
    }
    Some((media, data.to_owned()))
}

fn base64_of(data: &FileData) -> &str {
    let text = data.base64.trim();
    text.strip_prefix("data:")
        .and_then(|rest| rest.split_once(',').map(|(_, value)| value))
        .unwrap_or(text)
}

/// An image the client can send, or nothing.
pub fn image_of(url: &str) -> Option<(String, String)> {
    let (media, data) = decode_data_url(url)?;
    let detected = IMAGE_MARKS
        .iter()
        .find(|(mark, _)| data.starts_with(*mark))
        .map(|(_, kind)| (*kind).to_owned())
        .unwrap_or(media);
    IMAGE_TYPES
        .contains(&detected.as_str())
        .then_some((detected, data))
}

pub fn image_of_file(media_type: &str, data: &FileData) -> Option<(String, String)> {
    if !media_type.starts_with("image") {
        return None;
    }
    let base64 = base64_of(data).to_owned();
    if base64.is_empty() {
        return None;
    }
    let detected = IMAGE_MARKS
        .iter()
        .find(|(mark, _)| base64.starts_with(*mark))
        .map(|(_, kind)| (*kind).to_owned())
        .unwrap_or_else(|| media_type.to_owned());
    IMAGE_TYPES
        .contains(&detected.as_str())
        .then_some((detected, base64))
}

pub fn file_text(media_type: &str, filename: Option<&str>, data: &FileData) -> String {
    if media_type.starts_with("text/") {
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(base64_of(data))
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok());
        if let Some(text) = decoded {
            return text;
        }
    }
    format!(
        "[Attached file {} ({media_type}) cannot be shown to this model.]",
        filename.unwrap_or("")
    )
    .replacen("  ", " ", 1)
}

pub(super) fn file_block(media_type: &str, filename: Option<&str>, data: &FileData) -> Value {
    if let Some((image_type, bytes)) = image_of_file(media_type, data) {
        return json!({
            "type": "image",
            "source": { "type": "base64", "media_type": image_type, "data": bytes }
        });
    }
    if media_type == "application/pdf" {
        return json!({
            "type": "document",
            "source": {
                "type": "base64",
                "media_type": media_type,
                "data": base64_of(data)
            }
        });
    }
    text(file_text(media_type, filename, data))
}

pub(super) fn image_block(url: &str) -> Value {
    match image_of(url) {
        Some((media, data)) => json!({
            "type": "image",
            "source": { "type": "base64", "media_type": media, "data": data }
        }),
        None => text("[Attached image cannot be shown to this model.]"),
    }
}

pub(super) fn has_content(block: &Value) -> bool {
    match block.get("type").and_then(Value::as_str) {
        Some("text") => block
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.trim().is_empty()),
        _ => true,
    }
}

pub fn output_text(output: &ToolResultOutput) -> String {
    match output {
        ToolResultOutput::Text { value } | ToolResultOutput::ErrorText { value } => value.clone(),
        ToolResultOutput::Json { value } | ToolResultOutput::ErrorJson { value } => {
            serde_json::to_string(value).unwrap_or_default()
        }
        ToolResultOutput::ExecutionDenied { reason } => reason
            .clone()
            .unwrap_or_else(|| "The person did not allow this call.".to_owned()),
        ToolResultOutput::Content { .. } => String::new(),
    }
}

pub fn output_blocks(output: &ToolResultOutput) -> Vec<Value> {
    let blocks: Vec<Value> = match output {
        ToolResultOutput::Content { value } => value
            .iter()
            .map(|part| match part {
                ContentPart::Text { text: value } => text(value.clone()),
                ContentPart::File {
                    media_type,
                    filename,
                    data,
                } => file_block(media_type, filename.as_deref(), data),
                ContentPart::ImageUrl { image_url } => image_block(&image_url.url),
            })
            .collect(),
        other => vec![text(output_text(other))],
    };
    blocks.into_iter().filter(has_content).collect()
}

const MAX_ERROR_CHARS: usize = 10_000;

pub(super) fn mcp_result_of(output: &NativeToolOutput) -> Value {
    let tool_output = match output {
        NativeToolOutput::Text(value) => crate::llm::tool_output::ToolResultOutput::Text {
            value: value.clone(),
        },
        NativeToolOutput::ErrorText(value) => {
            crate::llm::tool_output::ToolResultOutput::ErrorText {
                value: value.clone(),
            }
        }
        NativeToolOutput::Json(value) => crate::llm::tool_output::ToolResultOutput::Json {
            value: value.clone(),
        },
        NativeToolOutput::ErrorJson(value) => {
            crate::llm::tool_output::ToolResultOutput::ErrorJson {
                value: value.clone(),
            }
        }
        NativeToolOutput::ExecutionDenied(reason) => {
            crate::llm::tool_output::ToolResultOutput::ExecutionDenied {
                reason: reason.clone(),
            }
        }
        NativeToolOutput::Content(value) => crate::llm::tool_output::ToolResultOutput::Content {
            value: value.clone(),
        },
    };
    if let crate::llm::tool_output::ToolResultOutput::Content { value } = &tool_output {
        let content: Vec<Value> = value
            .iter()
            .map(|part| match part {
                ContentPart::Text { text } => json!({ "type": "text", "text": text }),
                ContentPart::File {
                    media_type,
                    filename,
                    data,
                } => match image_of_file(media_type, data) {
                    Some((kind, bytes)) => {
                        json!({ "type": "image", "data": bytes, "mimeType": kind })
                    }
                    None => json!({
                        "type": "text",
                        "text": file_text(media_type, filename.as_deref(), data),
                    }),
                },
                ContentPart::ImageUrl { image_url } => match image_of(&image_url.url) {
                    Some((kind, bytes)) => {
                        json!({ "type": "image", "data": bytes, "mimeType": kind })
                    }
                    None => json!({
                        "type": "text",
                        "text": "[Attached image cannot be shown to this model.]",
                    }),
                },
            })
            .collect();
        return json!({ "content": content });
    }
    let text = output_text(&tool_output);
    if !output.is_failure() {
        return json!({ "content": [{ "type": "text", "text": text }] });
    }
    if text.encode_utf16().count() > MAX_ERROR_CHARS {
        json!({ "content": [{ "type": "text", "text": format!("Error: {text}") }] })
    } else {
        json!({
            "content": [{ "type": "text", "text": text }],
            "isError": true
        })
    }
}
