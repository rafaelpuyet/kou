//! Transcript media handling: inline bytes become references before storing, and references
//! read the file back on replay with a textual note when it is gone.
use serde_json::{Map, Value, json};

use super::messages::ChatMessage;
use super::model_media::{
    MediaModality, media_modalities_in, replace_unsupported_media, strip_unsupported_media,
};
use super::provider_main::ModelCapabilities;
use super::stored::{stored_text, stored_value};
use crate::session::{TranscriptMessage, TranscriptRole};

const MAX_REHYDRATE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_TRANSCRIPT_TEXT: usize = 4000;

pub fn byte_length_of(data: Option<&Value>) -> Option<u64> {
    match data? {
        Value::String(text) => Some((text.len() as u64) * 3 / 4),
        Value::Array(items) => Some(items.len() as u64),
        _ => None,
    }
}

fn media_bytes_of(data: Option<&Value>) -> Option<u64> {
    match data? {
        Value::String(text) => super::messages::FileData {
            base64: text.trim().to_owned(),
        }
        .decode()
        .map(|bytes| bytes.len() as u64)
        .or_else(|| byte_length_of(data)),
        Value::Array(items) => Some(items.len() as u64),
        _ => None,
    }
}

fn media_ref_for(
    record: &Map<String, Value>,
    media_type: &str,
    data: Option<&Value>,
) -> Option<Value> {
    let bytes = media_bytes_of(data)?;
    let path = record
        .get("filename")
        .and_then(Value::as_str)
        .or_else(|| record.get("path").and_then(Value::as_str))
        .unwrap_or("");
    Some(json!({
        "type": "media-ref",
        "path": path,
        "mediaType": media_type,
        "bytes": bytes,
    }))
}

/// Replaces inline file bytes with a reference (path, MIME, size) before storing.
pub fn sanitize_value(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sanitize_value).collect()),
        Value::Object(record) => {
            match record.get("type").and_then(Value::as_str) {
                Some("file") => {
                    let data = record.get("data");
                    let inner = match data.and_then(Value::as_object) {
                        Some(object)
                            if object.get("type").and_then(Value::as_str) == Some("data") =>
                        {
                            object.get("data")
                        }
                        _ => data,
                    };
                    let media_type = record
                        .get("mediaType")
                        .and_then(Value::as_str)
                        .unwrap_or("application/octet-stream");
                    if let Some(reference) = media_ref_for(record, media_type, inner) {
                        return reference;
                    }
                }
                Some("image") => {
                    let media_type = record
                        .get("mediaType")
                        .and_then(Value::as_str)
                        .unwrap_or("image/*");
                    if let Some(reference) = media_ref_for(record, media_type, record.get("image"))
                    {
                        return reference;
                    }
                }
                _ => {}
            }
            let mut out = Map::new();
            for (key, item) in record {
                out.insert(key.clone(), sanitize_value(item));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Re-reads referenced media from disk on replay; a missing file leaves a textual note.
pub fn rehydrate_media(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(rehydrate_media).collect()),
        Value::Object(record) => {
            if record.get("type").and_then(Value::as_str) == Some("media-ref")
                && let (Some(path), Some(media_type)) = (
                    record.get("path").and_then(Value::as_str),
                    record.get("mediaType").and_then(Value::as_str),
                )
            {
                if !path.is_empty()
                    && let Ok(metadata) = std::fs::metadata(path)
                    && metadata.len() <= MAX_REHYDRATE_BYTES
                    && let Ok(bytes) = std::fs::read(path)
                {
                    let data: Vec<Value> = bytes.into_iter().map(|byte| json!(byte)).collect();
                    return json!({
                        "type": "file",
                        "data": {"type": "data", "data": data},
                        "mediaType": media_type,
                        "filename": path,
                    });
                }
                let shown = if path.is_empty() {
                    "(unknown path)"
                } else {
                    path
                };
                return json!({
                    "type": "text",
                    "text": format!(
                        "[media file is no longer available: {shown} ({media_type})]"
                    ),
                });
            }
            let mut out = Map::new();
            for (key, item) in record {
                out.insert(key.clone(), rehydrate_media(item));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn role_of(role: &str) -> TranscriptRole {
    match role {
        "assistant" => TranscriptRole::Assistant,
        "tool" => TranscriptRole::Tool,
        "system" => TranscriptRole::System,
        _ => TranscriptRole::User,
    }
}

pub fn message_text(message: &ChatMessage) -> String {
    stored_text(&sanitize_value(&stored_value(message)))
}

pub fn to_transcript_message(message: &ChatMessage) -> TranscriptMessage {
    let clean = sanitize_value(&stored_value(message));
    TranscriptMessage {
        role: role_of(message.role()),
        content: stored_text(&clean)
            .chars()
            .take(MAX_TRANSCRIPT_TEXT)
            .collect(),
        name: None,
        at: None,
        raw: Some(clean.to_string()),
    }
}

fn rewrite_chat_messages(
    messages: &[ChatMessage],
    rewrite: impl Fn(&[Value]) -> Vec<Value>,
) -> Vec<ChatMessage> {
    let values: Vec<Value> = messages
        .iter()
        .filter_map(|message| serde_json::to_value(message).ok())
        .collect();
    if values.len() != messages.len() {
        return messages.to_vec();
    }
    let rewritten = rewrite(&values);
    if rewritten == values {
        return messages.to_vec();
    }
    match rewritten
        .into_iter()
        .map(serde_json::from_value::<ChatMessage>)
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(messages) => messages,
        Err(_) => messages.to_vec(),
    }
}

pub fn strip_unsupported_chat_media(
    messages: &[ChatMessage],
    capabilities: Option<&ModelCapabilities>,
) -> Vec<ChatMessage> {
    rewrite_chat_messages(messages, |values| {
        strip_unsupported_media(values, capabilities)
    })
}

pub fn replace_unsupported_chat_media(
    messages: &[ChatMessage],
    modalities: &[MediaModality],
) -> (Vec<ChatMessage>, bool) {
    let values: Vec<Value> = messages
        .iter()
        .filter_map(|message| serde_json::to_value(message).ok())
        .collect();
    if values.len() != messages.len() {
        return (messages.to_vec(), false);
    }
    let rewritten = replace_unsupported_media(&values, modalities);
    if !rewritten.changed {
        return (messages.to_vec(), false);
    }
    match rewritten
        .messages
        .into_iter()
        .map(serde_json::from_value::<ChatMessage>)
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(messages) => (messages, true),
        Err(_) => (messages.to_vec(), false),
    }
}

pub fn chat_media_modalities(messages: &[ChatMessage]) -> Vec<MediaModality> {
    let values: Vec<Value> = messages
        .iter()
        .filter_map(|message| serde_json::to_value(message).ok())
        .collect();
    media_modalities_in(&Value::Array(values))
}

/// A product instruction sent mid-turn: stored as what the provider received, named apart from
/// the person's words.
pub fn harness_note(text: &str) -> TranscriptMessage {
    let mut message = to_transcript_message(&ChatMessage::user(text));
    message.name = Some("harness".to_owned());
    message
}
