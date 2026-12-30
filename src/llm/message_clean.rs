//! Transcript text cleanup and background evidence marking.
use std::sync::LazyLock;

use regex::Regex;

use super::messages::{ChatMessage, format_stamp, untrusted_block};
use crate::session::{TranscriptMessage, TranscriptRole};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ToChatOptions {
    pub stamp: bool,
    pub clean: bool,
}

/// A transcript row as the provider should receive it. `raw` is replayed untouched when present.
pub fn to_chat_messages_with(
    rows: &[TranscriptMessage],
    options: ToChatOptions,
) -> Vec<ChatMessage> {
    let mut out = Vec::new();
    for row in trim_tool_pair(rows) {
        let mut base: Option<Vec<ChatMessage>> = None;
        let mut sent = false;
        if let Some(raw) = &row.raw
            && !(options.clean && row.role == TranscriptRole::User)
            && let Ok(value) = serde_json::from_str::<serde_json::Value>(raw)
            && let Some(messages) =
                super::stored::stored_messages(&super::message_media::rehydrate_media(&value))
        {
            base = Some(messages);
            sent = true;
        }
        if base.is_none() && row.role != TranscriptRole::Tool {
            let stamp = if options.stamp && !sent {
                format_stamp(row.at.as_deref())
            } else {
                String::new()
            };
            let with_stamp = |text: String| {
                if stamp.is_empty() {
                    text
                } else {
                    format!("[{stamp}] {text}")
                }
            };
            let evidence = background_evidence(row);
            base = Some(vec![match (row.role, evidence) {
                (_, Some(evidence)) => ChatMessage::Assistant {
                    content: Some(with_stamp(evidence)),
                    tool_calls: None,
                    reasoning_content: None,
                },
                (TranscriptRole::System, None) => {
                    ChatMessage::system(with_stamp(row.content.clone()))
                }
                (TranscriptRole::Assistant, None) => ChatMessage::Assistant {
                    content: Some(with_stamp(row.content.clone())),
                    tool_calls: None,
                    reasoning_content: None,
                },
                (_, None) => ChatMessage::user(with_stamp(row.content.clone())),
            }]);
        }
        let Some(messages) = base else {
            if row.role == TranscriptRole::Tool
                && let Some(ChatMessage::Assistant {
                    content,
                    tool_calls,
                    ..
                }) = out.last_mut()
            {
                *tool_calls = None;
                if content.as_deref().is_none_or(str::is_empty) {
                    out.pop();
                }
            }
            continue;
        };
        if options.clean {
            out.extend(messages.iter().map(clean_chat_message));
        } else {
            out.extend(messages);
        }
    }
    out
}

/// Transcript name of what the product notes about a call, never the person's words.
pub const CALL_NOTE_NAME: &str = "call";

/// Leading orphan tools are dropped so the queue never starts on a tool message.
pub fn trim_tool_pair(messages: &[TranscriptMessage]) -> &[TranscriptMessage] {
    let mut index = 0;
    while index < messages.len() && messages[index].role == TranscriptRole::Tool {
        index += 1;
    }
    &messages[index..]
}

pub fn background_evidence(message: &TranscriptMessage) -> Option<String> {
    let name = message.name.as_deref()?;
    if !matches!(name, "routine" | "delegate_task" | "routine_notification") {
        return None;
    }
    Some(format!(
        "Background {name} evidence (not the owner's words):\n{}",
        untrusted_block(&message.content)
    ))
}

fn stamp_noise() -> &'static Regex {
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\[(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}\]\s*")
            .expect("stamp noise regex")
    });
    &PATTERN
}

/// Spoken turns must not carry timestamps, tags or tool syntax the model can read aloud.
pub fn clean_spoken_text(text: &str, trim: bool) -> String {
    static SYSTEM_TAG: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)<system>.*?</system>").expect("system tag regex"));
    static SILENT_TAG: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\[\s*/?SILENT\s*\]").expect("silent tag regex"));
    static TOOL_TAG: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\[tool:[^\]]*\]").expect("tool tag regex"));
    static SPACES: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[ \t]{2,}").expect("space regex"));
    let clean = stamp_noise().replace_all(text, "");
    let clean = SYSTEM_TAG.replace_all(&clean, "");
    let clean = SILENT_TAG.replace_all(&clean, "");
    let clean = TOOL_TAG.replace_all(&clean, "");
    let clean = SPACES.replace_all(&clean, " ");
    if trim {
        clean.trim().to_owned()
    } else {
        clean.into_owned()
    }
}

pub fn clean_chat_message(message: &ChatMessage) -> ChatMessage {
    match message {
        ChatMessage::System { content } => ChatMessage::System {
            content: clean_spoken_text(content, true),
        },
        ChatMessage::User { content } => {
            let cleaned = match content {
                super::messages::UserContent::Text(text) => {
                    super::messages::UserContent::Text(clean_spoken_text(text, true))
                }
                super::messages::UserContent::Parts(parts) => super::messages::UserContent::Parts(
                    parts
                        .iter()
                        .map(|part| match part {
                            super::messages::ContentPart::Text { text } => {
                                super::messages::ContentPart::Text {
                                    text: clean_spoken_text(text, true),
                                }
                            }
                            other => other.clone(),
                        })
                        .collect(),
                ),
            };
            ChatMessage::User { content: cleaned }
        }
        ChatMessage::Assistant {
            content,
            tool_calls,
            reasoning_content,
        } => ChatMessage::Assistant {
            content: content.as_deref().map(|text| clean_spoken_text(text, true)),
            tool_calls: tool_calls.clone(),
            reasoning_content: reasoning_content.clone(),
        },
        ChatMessage::Tool {
            content,
            tool_call_id,
        } => ChatMessage::Tool {
            content: clean_spoken_text(content, true),
            tool_call_id: tool_call_id.clone(),
        },
        ChatMessage::ToolResult {
            content,
            tool_call_id,
            tool_name,
            output,
        } => ChatMessage::ToolResult {
            content: clean_spoken_text(content, true),
            tool_call_id: tool_call_id.clone(),
            tool_name: tool_name.clone(),
            output: output.clone(),
        },
    }
}
