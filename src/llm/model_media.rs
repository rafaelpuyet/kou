//! Model media capabilities are tri-state per modality: true, false or unknown (absent).
//! Unknown means optimistic attachment: the provider confirms or rejects it on use.
use serde_json::{Map, Value, json};

use super::provider_main::ModelCapabilities;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MediaModality {
    Image,
    Audio,
    Video,
    Document,
}

impl MediaModality {
    pub fn as_str(self) -> &'static str {
        match self {
            MediaModality::Image => "image",
            MediaModality::Audio => "audio",
            MediaModality::Video => "video",
            MediaModality::Document => "document",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapabilityField {
    Vision,
    Audio,
    Video,
    Documents,
}

pub fn capability_field(modality: MediaModality) -> CapabilityField {
    match modality {
        MediaModality::Image => CapabilityField::Vision,
        MediaModality::Audio => CapabilityField::Audio,
        MediaModality::Video => CapabilityField::Video,
        MediaModality::Document => CapabilityField::Documents,
    }
}

pub fn modality_for_mime(mime: &str) -> Option<MediaModality> {
    let lower = mime.split(';').next().unwrap_or("").trim().to_lowercase();
    if lower == "image" || lower.starts_with("image/") {
        Some(MediaModality::Image)
    } else if lower == "audio" || lower.starts_with("audio/") {
        Some(MediaModality::Audio)
    } else if lower == "video" || lower.starts_with("video/") {
        Some(MediaModality::Video)
    } else if lower == "application/pdf" {
        Some(MediaModality::Document)
    } else {
        None
    }
}

/// False only when the capability is known unsupported; unknown stays optimistic.
pub fn supports_modality_capability(
    capabilities: Option<&ModelCapabilities>,
    modality: MediaModality,
) -> bool {
    let Some(capabilities) = capabilities else {
        return true;
    };
    let value = match capability_field(modality) {
        CapabilityField::Vision => capabilities.vision,
        CapabilityField::Audio => capabilities.audio,
        CapabilityField::Video => capabilities.video,
        CapabilityField::Documents => capabilities.documents,
    };
    value != Some(false)
}

fn media_part_modality(part: &Map<String, Value>) -> Option<MediaModality> {
    match part.get("type").and_then(Value::as_str) {
        Some("file") | Some("media-ref") => part
            .get("mediaType")
            .and_then(Value::as_str)
            .and_then(modality_for_mime),
        Some("image") => match part.get("mediaType").and_then(Value::as_str) {
            Some(media_type) => modality_for_mime(media_type),
            None => Some(MediaModality::Image),
        },
        _ => None,
    }
}

/// Walks model messages or prompts and lists the media modalities they carry.
pub fn media_modalities_in(value: &Value) -> Vec<MediaModality> {
    let mut found = Vec::new();
    visit_modalities(value, &mut found);
    found
}

fn visit_modalities(node: &Value, found: &mut Vec<MediaModality>) {
    match node {
        Value::Array(items) => {
            for item in items {
                visit_modalities(item, found);
            }
        }
        Value::Object(record) => {
            if let Some(output) = record.get("output").and_then(Value::as_object)
                && output.get("type").and_then(Value::as_str) == Some("content")
                && let Some(value) = output.get("value")
                && value.is_array()
            {
                visit_modalities(value, found);
            }
            if record.get("type").and_then(Value::as_str) == Some("tool-result") {
                return;
            }
            if let Some(modality) = media_part_modality(record) {
                if !found.contains(&modality) {
                    found.push(modality);
                }
                return;
            }
            if let Some(content) = record.get("content").filter(|value| value.is_array()) {
                visit_modalities(content, found);
            }
        }
        _ => {}
    }
}

pub type MediaNote<'a> = &'a dyn Fn(&Map<String, Value>, MediaModality) -> String;

pub struct RewrittenMedia {
    pub messages: Vec<Value>,
    pub changed: bool,
}

fn rewrite_node(
    node: &Value,
    should_replace: &dyn Fn(MediaModality, &Map<String, Value>) -> bool,
    note: &dyn Fn(&Map<String, Value>, MediaModality) -> String,
) -> (Value, bool) {
    match node {
        Value::Array(items) => {
            let mut changed = false;
            let out: Vec<Value> = items
                .iter()
                .map(|item| {
                    let (value, item_changed) = rewrite_node(item, should_replace, note);
                    changed |= item_changed;
                    value
                })
                .collect();
            (Value::Array(out), changed)
        }
        Value::Object(record) => {
            if let Some(output) = record.get("output").and_then(Value::as_object)
                && output.get("type").and_then(Value::as_str) == Some("content")
                && let Some(value) = output.get("value")
                && value.is_array()
            {
                let (next_content, changed) = rewrite_node(value, should_replace, note);
                if changed {
                    let mut next_output = output.clone();
                    next_output.insert("value".to_owned(), next_content);
                    let mut next_record = record.clone();
                    next_record.insert("output".to_owned(), Value::Object(next_output));
                    return (Value::Object(next_record), true);
                }
                if record.get("type").and_then(Value::as_str) == Some("tool-result") {
                    return (node.clone(), false);
                }
            } else if record.get("type").and_then(Value::as_str) == Some("tool-result") {
                return (node.clone(), false);
            }
            if let Some(modality) = media_part_modality(record)
                && should_replace(modality, record)
            {
                return (
                    json!({"type": "text", "text": note(record, modality)}),
                    true,
                );
            }
            if let Some(content) = record.get("content").filter(|value| value.is_array()) {
                let (next_content, changed) = rewrite_node(content, should_replace, note);
                if changed {
                    let mut next_record = record.clone();
                    next_record.insert("content".to_owned(), next_content);
                    return (Value::Object(next_record), true);
                }
            }
            (node.clone(), false)
        }
        _ => (node.clone(), false),
    }
}

/// Replaces media content parts matching `should_replace` with a text note the model can read.
pub fn rewrite_media_parts(
    messages: &[Value],
    should_replace: &dyn Fn(MediaModality, &Map<String, Value>) -> bool,
    note: Option<MediaNote<'_>>,
) -> RewrittenMedia {
    let default_note =
        |part: &Map<String, Value>, modality: MediaModality| media_note(part, modality);
    let note = note.unwrap_or(&default_note);
    let (value, changed) = rewrite_node(&Value::Array(messages.to_vec()), should_replace, note);
    let messages = match value {
        Value::Array(items) => items,
        _ => messages.to_vec(),
    };
    RewrittenMedia { messages, changed }
}

pub fn replace_unsupported_media(
    messages: &[Value],
    modalities: &[MediaModality],
) -> RewrittenMedia {
    rewrite_media_parts(
        messages,
        &|modality, _| modalities.contains(&modality),
        None,
    )
}

pub fn strip_unsupported_media(
    messages: &[Value],
    capabilities: Option<&ModelCapabilities>,
) -> Vec<Value> {
    let Some(capabilities) = capabilities else {
        return messages.to_vec();
    };
    rewrite_media_parts(
        messages,
        &|modality, _| !supports_modality_capability(Some(capabilities), modality),
        None,
    )
    .messages
}

fn basename(raw: &str) -> String {
    raw.rsplit(['/', '\\']).next().unwrap_or(raw).to_owned()
}

fn media_note(part: &Map<String, Value>, modality: MediaModality) -> String {
    let media_type = part
        .get("mediaType")
        .and_then(Value::as_str)
        .unwrap_or(modality.as_str());
    let raw = part
        .get("filename")
        .and_then(Value::as_str)
        .or_else(|| part.get("path").and_then(Value::as_str))
        .unwrap_or("");
    let label = if raw.is_empty() {
        "file".to_owned()
    } else {
        basename(raw)
    };
    let name = modality.as_str();
    format!(
        "[attachment {label} ({media_type}): {name} input is not supported by the active model ({media_type})]"
    )
}

pub use super::model_media_error::{error_status, error_text, unsupported_modalities};
