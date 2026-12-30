//! Media travels encoded in the request body and providers refuse a body over their size whole.
//! Every model call is kept under one limit by replacing the oldest media with notes.
use std::cell::{Cell, RefCell};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

use super::messages::ChatMessage;
use super::model_media::{RewrittenMedia, error_status, error_text, rewrite_media_parts};
use super::stream::StreamError;

/// Encoded media in one request; text is bounded by the context window and fits in the margin.
pub const MAX_MEDIA_BYTES: u64 = 40 * 1024 * 1024;

fn too_large() -> &'static Regex {
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)\b(?:request|payload|body|bodies)\b[^.\n]{0,40}\b(?:too large|at most|exceed)",
        )
        .expect("too large regex")
    });
    &PATTERN
}

fn byte_length_of(data: Option<&Value>) -> Option<u64> {
    super::message_media::byte_length_of(data)
}

fn encoded_bytes(part: &Map<String, Value>) -> u64 {
    let data = part.get("data").or_else(|| part.get("image"));
    let inner = match data.and_then(Value::as_object) {
        Some(inner) if inner.get("type").and_then(Value::as_str) == Some("data") => {
            inner.get("data")
        }
        _ => data,
    };
    let length = byte_length_of(inner).unwrap_or(0);
    length.saturating_mul(4).div_ceil(3)
}

pub fn media_sizes(messages: &[Value]) -> Vec<u64> {
    let sizes = RefCell::new(Vec::new());
    rewrite_media_parts(
        messages,
        &|_modality, part| {
            sizes.borrow_mut().push(encoded_bytes(part));
            false
        },
        None,
    );
    sizes.into_inner()
}

/// Replaces the oldest media with notes; walks forward and frees half the limit each time it is
/// crossed, so the same history always gets the same cut and cached prefixes stay stable.
pub fn fit_media(messages: &[Value], limit: u64) -> RewrittenMedia {
    let sizes = media_sizes(messages);
    let mut first = 0usize;
    let mut kept = 0u64;
    for (index, size) in sizes.iter().enumerate() {
        kept = kept.saturating_add(*size);
        if kept <= limit {
            continue;
        }
        while first < index && kept > limit / 2 {
            kept = kept.saturating_sub(sizes[first]);
            first += 1;
        }
        if kept <= limit {
            continue;
        }
        kept = 0;
        first = index + 1;
    }
    let index = Cell::new(0usize);
    let note = move |part: &Map<String, Value>, modality: super::model_media::MediaModality| {
        let path = part.get("filename").and_then(Value::as_str).unwrap_or("");
        if encoded_bytes(part) > limit {
            let label = if path.is_empty() {
                "unnamed file"
            } else {
                path
            };
            return format!(
                "[{} too large to send to this model: {label}]",
                modality.as_str()
            );
        }
        let location = if std::path::Path::new(path).is_absolute() {
            format!("; read {path} to see it again")
        } else {
            String::new()
        };
        format!(
            "[older {} removed to keep the request small{location}]",
            modality.as_str()
        )
    };
    rewrite_media_parts(
        messages,
        &|_modality, _| {
            let current = index.get();
            index.set(current + 1);
            current < first
        },
        Some(&note),
    )
}

pub fn refused_for_size(error: &StreamError) -> bool {
    if error_status(error) == Some(413) {
        return true;
    }
    matches!(error_status(error), None | Some(400)) && too_large().is_match(&error_text(error))
}

fn values_of(messages: &[ChatMessage]) -> Option<Vec<Value>> {
    let values: Vec<Value> = messages
        .iter()
        .filter_map(|message| serde_json::to_value(message).ok())
        .collect();
    (values.len() == messages.len()).then_some(values)
}

pub fn media_sizes_of(messages: &[ChatMessage]) -> Vec<u64> {
    values_of(messages)
        .map(|values| media_sizes(&values))
        .unwrap_or_default()
}

pub fn fit_media_messages(messages: &[ChatMessage], limit: u64) -> (Vec<ChatMessage>, bool) {
    let Some(values) = values_of(messages) else {
        return (messages.to_vec(), false);
    };
    let fitted = fit_media(&values, limit);
    if !fitted.changed {
        return (messages.to_vec(), false);
    }
    match fitted
        .messages
        .into_iter()
        .map(serde_json::from_value::<ChatMessage>)
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(next) => (next, true),
        Err(_) => (messages.to_vec(), false),
    }
}

/// The tighter limit tried after a provider refuses a request for its size.
pub fn retry_limit(sizes: &[u64]) -> Option<u64> {
    let last = *sizes.last()?;
    let total: u64 = sizes.iter().sum();
    if sizes.len() == 1 {
        Some(total.saturating_sub(1))
    } else {
        Some(last.max(total / 4))
    }
}
