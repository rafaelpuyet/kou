//! Tool results that carry media: references turn into model file parts, user attachments are
//! checked per modality and kept inside the readable roots.
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::llm::messages::ContentPart;
use crate::llm::model_media::{MediaModality, supports_modality_capability};
use crate::llm::provider_main::ModelCapabilities;
use crate::llm::tool_output::ToolResultOutput;
use crate::memory::path_util::resolve_real;
use crate::session::read_user_attachments;

use super::context::{MAX_IMAGE_BYTES, MAX_MEDIA_BYTES};
use super::image_info::{sniff_image, unsupported_for_vision};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Image,
    Audio,
    Video,
    Document,
    Other,
}

impl MediaKind {
    pub fn as_str(self) -> &'static str {
        match self {
            MediaKind::Image => "image",
            MediaKind::Audio => "audio",
            MediaKind::Video => "video",
            MediaKind::Document => "document",
            MediaKind::Other => "other",
        }
    }

    fn modality(self) -> Option<MediaModality> {
        match self {
            MediaKind::Image => Some(MediaModality::Image),
            MediaKind::Audio => Some(MediaModality::Audio),
            MediaKind::Video => Some(MediaModality::Video),
            MediaKind::Document => Some(MediaModality::Document),
            MediaKind::Other => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaRef {
    pub path: String,
    pub mime: String,
}

pub fn normalized_mime(mime: &str) -> String {
    mime.split(';').next().unwrap_or("").trim().to_lowercase()
}

pub fn media_kind(mime: &str) -> MediaKind {
    let lower = normalized_mime(mime);
    if lower.starts_with("image/") {
        MediaKind::Image
    } else if lower.starts_with("audio/") {
        MediaKind::Audio
    } else if lower.starts_with("video/") {
        MediaKind::Video
    } else if lower == "application/pdf" {
        MediaKind::Document
    } else {
        MediaKind::Other
    }
}

pub fn is_audio_input_supported(mime: &str) -> bool {
    matches!(
        normalized_mime(mime).as_str(),
        "audio/wav" | "audio/x-wav" | "audio/mpeg" | "audio/mp3"
    )
}

pub fn is_document_input_supported(mime: &str) -> bool {
    normalized_mime(mime) == "application/pdf"
}

/// True when the model accepts a media modality or its capability is still unknown.
pub fn supports_modality(capabilities: Option<&ModelCapabilities>, kind: MediaModality) -> bool {
    supports_modality_capability(capabilities, kind)
}

pub fn media_refs(output: &Value) -> Option<Vec<MediaRef>> {
    let record = output.as_object()?;
    let raw = record.get("media")?.as_array()?;
    if raw.is_empty() {
        return None;
    }
    let mut refs = Vec::with_capacity(raw.len());
    for item in raw {
        let entry = item.as_object()?;
        let path = entry.get("path")?.as_str()?;
        let mime = entry.get("mime")?.as_str()?;
        refs.push(MediaRef {
            path: path.to_owned(),
            mime: mime.to_owned(),
        });
    }
    Some(refs)
}

pub fn with_media(mut output: Value, refs: &[MediaRef]) -> Value {
    if refs.is_empty() {
        return output;
    }
    if let Some(object) = output.as_object_mut() {
        object.insert(
            "media".to_owned(),
            Value::Array(
                refs.iter()
                    .map(|reference| json!({"path": reference.path, "mime": reference.mime}))
                    .collect(),
            ),
        );
    }
    output
}

fn file_part(bytes: &[u8], media_type: &str, filename: &str) -> ContentPart {
    ContentPart::file(media_type, filename, bytes)
}

/// Tool output conversion: text/JSON as usual, or content parts with the referenced files.
pub fn media_result_output(output: &Value) -> ToolResultOutput {
    let Some(refs) = media_refs(output) else {
        return match output {
            Value::String(text) => ToolResultOutput::Text {
                value: text.clone(),
            },
            other => ToolResultOutput::Json {
                value: other.clone(),
            },
        };
    };
    let mut rest = output.as_object().cloned().unwrap_or_default();
    rest.remove("media");
    let mut parts = vec![ContentPart::Text {
        text: serde_json::to_string(&Value::Object(rest)).unwrap_or_default(),
    }];
    for reference in refs {
        match fs::read(&reference.path) {
            Ok(bytes) => parts.push(file_part(&bytes, &reference.mime, &reference.path)),
            Err(_) => parts.push(ContentPart::Text {
                text: format!("[media file is no longer available: {}]", reference.path),
            }),
        }
    }
    ToolResultOutput::Content { value: parts }
}

/// Converts a tool's serialized result into the structured output the model receives.
pub fn model_output_from_content(content: &str) -> ToolResultOutput {
    match serde_json::from_str::<Value>(content) {
        Ok(value) => {
            if media_refs(&value).is_some() {
                media_result_output(&value)
            } else {
                ToolResultOutput::Json { value }
            }
        }
        Err(_) => ToolResultOutput::Text {
            value: content.to_owned(),
        },
    }
}

pub fn media_model_output(output: &Value) -> Value {
    serde_json::to_value(media_result_output(output)).unwrap_or(Value::Null)
}

fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

fn attachment_note(name: &str, mime: &str, reason: &str) -> ContentPart {
    let label = if name.trim().is_empty() {
        "file"
    } else {
        name.trim()
    };
    ContentPart::Text {
        text: format!("[attachment {label} ({mime}): {reason}]"),
    }
}

fn canonical_key(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

fn contains_path(root: &Path, target: &Path) -> bool {
    let root = canonical_key(root);
    let target = canonical_key(target);
    target == root || target.starts_with(&format!("{}/", root.trim_end_matches('/')))
}

fn assert_within_roots(
    path: &Path,
    roots: Option<&[PathBuf]>,
    kind: &str,
) -> Result<PathBuf, String> {
    let real = resolve_real(path).map_err(|error| error.to_string())?;
    if let Some(roots) = roots {
        let inside = roots.iter().any(|root| {
            resolve_real(root)
                .map(|resolved| contains_path(&resolved, &real))
                .unwrap_or(false)
        });
        if !inside {
            return Err(format!(
                "path is outside the {kind} roots ({})",
                display_path(&real)
            ));
        }
    }
    Ok(real)
}

/// Media parts for a user message's attachments when the active model supports each modality.
pub fn user_media_content_parts(
    data_dir: &Path,
    text: &str,
    capabilities: Option<&ModelCapabilities>,
    readable_roots: Option<&[PathBuf]>,
) -> Vec<ContentPart> {
    let Some(parsed) = read_user_attachments(text) else {
        return Vec::new();
    };
    let mut parts = Vec::new();
    for item in parsed.attachments {
        let mime = normalized_mime(&item.mime);
        let kind = media_kind(&mime);
        let Some(modality) = kind.modality() else {
            continue;
        };
        if !supports_modality(capabilities, modality) {
            parts.push(attachment_note(
                &item.name,
                &mime,
                &format!(
                    "{} input is not supported by the active model ({mime})",
                    kind.as_str()
                ),
            ));
            continue;
        }
        if kind == MediaKind::Audio && !is_audio_input_supported(&mime) {
            parts.push(attachment_note(
                &item.name,
                &mime,
                &format!("audio input format is not supported ({mime}); use wav or mp3"),
            ));
            continue;
        }
        if kind == MediaKind::Document && !is_document_input_supported(&mime) {
            parts.push(attachment_note(
                &item.name,
                &mime,
                &format!("document input format is not supported ({mime}); use PDF"),
            ));
            continue;
        }
        let candidate = if Path::new(&item.path).is_absolute() {
            PathBuf::from(&item.path)
        } else {
            data_dir.join(&item.path)
        };
        let real = match assert_within_roots(&candidate, readable_roots, "readable") {
            Ok(real) => real,
            Err(error) => {
                parts.push(attachment_note(&item.name, &mime, &error));
                continue;
            }
        };
        let bytes = match fs::read(&real) {
            Ok(bytes) => bytes,
            Err(_) => {
                parts.push(attachment_note(&item.name, &mime, "file is not available"));
                continue;
            }
        };
        if kind == MediaKind::Image {
            if bytes.len() > MAX_IMAGE_BYTES {
                parts.push(attachment_note(
                    &item.name,
                    &mime,
                    &format!("image too large: {} bytes", bytes.len()),
                ));
                continue;
            }
            let info = sniff_image(&bytes);
            if info.mime.is_empty() {
                parts.push(attachment_note(
                    &item.name,
                    &mime,
                    "unsupported image format",
                ));
                continue;
            }
            if let Some(reason) = unsupported_for_vision(&info) {
                parts.push(attachment_note(&item.name, &mime, &reason));
                continue;
            }
            parts.push(file_part(&bytes, &info.mime, &display_path(&real)));
        } else {
            if bytes.len() > MAX_MEDIA_BYTES {
                parts.push(attachment_note(
                    &item.name,
                    &mime,
                    &format!("{} too large: {} bytes", kind.as_str(), bytes.len()),
                ));
                continue;
            }
            parts.push(file_part(&bytes, &mime, &display_path(&real)));
        }
    }
    parts
}

pub fn user_media_parts(
    data_dir: &Path,
    text: &str,
    capabilities: Option<&ModelCapabilities>,
    readable_roots: Option<&[PathBuf]>,
) -> Vec<Value> {
    user_media_content_parts(data_dir, text, capabilities, readable_roots)
        .into_iter()
        .filter_map(|part| serde_json::to_value(part).ok())
        .collect()
}

/// Convenience for callers building a JSON object with media references.
pub fn with_media_object(mut output: Map<String, Value>, refs: &[MediaRef]) -> Value {
    with_media(Value::Object(std::mem::take(&mut output)), refs)
}
