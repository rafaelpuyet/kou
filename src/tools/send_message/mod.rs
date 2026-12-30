//! Pure validation for `send_message`: bubbles, legacy MEDIA markers, reactions and silence.
//! Delivery itself depends on the turn/channel runtime and is wired elsewhere.
mod refs;
mod runtime;
mod strip;
mod validate;

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

pub use refs::{
    ChannelDelivery, ChannelSender, DeliveryButton, ReactRef, Reactor, SendRef, SendResult,
};
pub use runtime::{SendMessageTool, description, handle_send_message, input_schema};
pub use strip::strip_silent_messages;
pub use validate::validate_delivery;

pub const SILENT_TOKEN: &str = "[SILENT]";
pub const INVALID_JSON: &str = "invalidJson";
pub const MAX_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;
pub(crate) const MAX_MESSAGE_CHARS: usize = 8000;

static MEDIA_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bMEDIA:(\S+)").expect("media regex"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeliveryBubble {
    pub text: String,
    pub media: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidDelivery {
    Bubbles {
        bubbles: Vec<DeliveryBubble>,
        reply_to: Option<u64>,
    },
    Emoji {
        emoji: String,
        reply_to: u64,
    },
    Silent,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidationFailure {
    pub reason: String,
    pub index: Option<usize>,
}

pub(crate) fn fail(reason: impl Into<String>) -> ValidationFailure {
    ValidationFailure {
        reason: reason.into(),
        index: None,
    }
}

pub(crate) fn fail_at(index: usize, reason: impl Into<String>) -> ValidationFailure {
    ValidationFailure {
        reason: reason.into(),
        index: Some(index),
    }
}

fn is_silent_token(line: &str) -> bool {
    let upper = line.trim().to_uppercase();
    matches!(
        upper.as_str(),
        "[SILENT]" | "SILENT" | "NO_REPLY" | "NO REPLY"
    )
}

/// Every spelling a model uses for "send nothing": silence as the whole text or on the first or
/// last line; mid-sentence it is content.
pub fn is_silent_text(text: &str) -> bool {
    let lines: Vec<&str> = text
        .split(['\n', '\r'])
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let Some(first) = lines.first() else {
        return false;
    };
    let last = lines.last().copied().unwrap_or(first);
    is_silent_token(first) || is_silent_token(last)
}

/// Strips legacy `MEDIA:<path>` markers and returns the remaining text with the paths in order.
pub fn extract_media(text: &str) -> (String, Vec<String>) {
    let mut cleaned = String::with_capacity(text.len());
    let mut media = Vec::new();
    let mut cursor = 0;
    for capture in MEDIA_RE.captures_iter(text) {
        let Some(found) = capture.get(0) else {
            continue;
        };
        cleaned.push_str(&text[cursor..found.start()]);
        if let Some(path) = capture.get(1) {
            media.push(path.as_str().to_owned());
        }
        cursor = found.end();
    }
    cleaned.push_str(&text[cursor..]);
    (cleaned, media)
}
