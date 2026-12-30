//! The message shapes the wire protocol uses, and the transcript conversion that keeps what the
//! provider already received byte for byte.
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::tool_output::ToolResultOutput;

/// One turn of a chat-completions conversation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "role", rename_all = "lowercase")]
pub enum ChatMessage {
    System {
        content: String,
    },
    User {
        content: UserContent,
    },
    Assistant {
        #[serde(default)]
        content: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_calls: Option<Vec<ToolCall>>,
        /// Reasoning models echo theirs back or refuse the next turn.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_content: Option<String>,
    },
    Tool {
        content: String,
        tool_call_id: String,
    },
    #[serde(rename = "tool_result")]
    ToolResult {
        content: String,
        tool_call_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
        output: ToolResultOutput,
    },
}

impl ChatMessage {
    pub fn system(content: impl Into<String>) -> Self {
        ChatMessage::System {
            content: content.into(),
        }
    }

    pub fn user(text: impl Into<String>) -> Self {
        ChatMessage::User {
            content: UserContent::Text(text.into()),
        }
    }

    pub fn tool_result(call: &ToolCall, content: impl Into<String>) -> Self {
        let content = content.into();
        ChatMessage::ToolResult {
            tool_call_id: call.id.clone(),
            tool_name: Some(call.function.name.clone()),
            output: ToolResultOutput::from_content(&content),
            content,
        }
    }

    pub fn role(&self) -> &'static str {
        match self {
            ChatMessage::System { .. } => "system",
            ChatMessage::User { .. } => "user",
            ChatMessage::Assistant { .. } => "assistant",
            ChatMessage::Tool { .. } | ChatMessage::ToolResult { .. } => "tool",
        }
    }

    pub fn is_tool(&self) -> bool {
        self.role() == "tool"
    }

    pub fn tool_call_id(&self) -> Option<&str> {
        match self {
            ChatMessage::Tool { tool_call_id, .. }
            | ChatMessage::ToolResult { tool_call_id, .. } => Some(tool_call_id),
            _ => None,
        }
    }

    pub fn tool_output(&self) -> Option<ToolResultOutput> {
        match self {
            ChatMessage::Tool { content, .. } => Some(ToolResultOutput::from_content(content)),
            ChatMessage::ToolResult { output, .. } => Some(output.clone()),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum UserContent {
    Text(String),
    Parts(Vec<ContentPart>),
}

impl UserContent {
    pub fn text(&self) -> String {
        match self {
            UserContent::Text(text) => text.clone(),
            UserContent::Parts(parts) => parts
                .iter()
                .filter_map(|part| match part {
                    ContentPart::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join(""),
        }
    }
}

pub use super::content::{ContentPart, FileData, ImageUrl};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub function: ToolFunction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolFunction {
    pub name: String,
    /// Arguments as the model wrote them: a JSON string, never re-encoded here.
    pub arguments: String,
}

impl ToolFunction {
    /// Providers reject a history with broken JSON, so a call written badly travels empty.
    pub fn sendable_arguments(&self) -> &str {
        match serde_json::from_str::<serde::de::IgnoredAny>(&self.arguments) {
            Ok(_) => &self.arguments,
            Err(_) => "{}",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolResult {
    pub tool_call_id: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolDefinition {
    #[serde(rename = "type")]
    pub kind: String,
    pub function: ToolSchema,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolSchema {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub parameters: Value,
}

fn normalize_schema(value: &mut Value) {
    match value {
        Value::Array(items) => {
            for item in items {
                normalize_schema(item);
            }
        }
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("object")
                && !map.contains_key("additionalProperties")
            {
                map.insert("additionalProperties".to_owned(), Value::Bool(false));
            }
            for item in map.values_mut() {
                normalize_schema(item);
            }
        }
        _ => {}
    }
}

impl ToolDefinition {
    pub fn function(
        name: impl Into<String>,
        description: Option<String>,
        mut parameters: Value,
    ) -> Self {
        if let Value::Object(map) = &mut parameters {
            map.entry("$schema").or_insert_with(|| {
                Value::String("http://json-schema.org/draft-07/schema#".to_owned())
            });
        }
        normalize_schema(&mut parameters);
        ToolDefinition {
            kind: "function".to_owned(),
            function: ToolSchema {
                name: name.into(),
                description,
                parameters,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatRole {
    System,
    User,
    Assistant,
    Tool,
}

/// One request to the provider, serialized exactly as the wire expects it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ModelRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<ToolDefinition>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    /// Effort level requested by the profile, when it names one.
    #[serde(rename = "reasoning_effort", skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// The subscription endpoints refuse a request that keeps the conversation server side.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub store: Option<bool>,
}

impl ModelRequest {
    pub fn new(model: impl Into<String>, messages: Vec<ChatMessage>) -> Self {
        ModelRequest {
            model: model.into(),
            messages,
            stream: true,
            tools: None,
            tool_choice: None,
            temperature: None,
            max_tokens: None,
            reasoning_effort: None,
            store: None,
        }
    }

    pub fn with_reasoning(mut self, level: &str) -> Self {
        self.reasoning_effort = super::fallback::reasoning_effort(level).map(str::to_owned);
        self
    }

    /// A follow-up call that must not act declares the same tools and forbids calling them.
    pub fn without_action(mut self) -> Self {
        self.tool_choice = Some("none".to_owned());
        self
    }
}

/// The answer of one non-streamed turn, used by tests and by providers that ignore `stream`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelResponse {
    pub content: Option<String>,
    #[serde(default)]
    pub tool_calls: Vec<ToolCall>,
    #[serde(default)]
    pub usage: TokenUsage,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenUsage {
    #[serde(rename = "prompt_tokens", alias = "inputTokens", default)]
    pub input: u64,
    #[serde(rename = "completion_tokens", alias = "outputTokens", default)]
    pub output: u64,
    #[serde(rename = "prompt_tokens_details", default, skip_serializing)]
    pub prompt_details: Option<PromptTokenDetails>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptTokenDetails {
    #[serde(rename = "cached_tokens", default)]
    pub cached: u64,
    /// Tokens written to the provider's cache for the next call.
    #[serde(
        rename = "cache_write_tokens",
        alias = "cache_creation_input_tokens",
        default,
        skip_serializing
    )]
    pub cache_write: u64,
}

impl TokenUsage {
    pub fn total(&self) -> u64 {
        self.input + self.output
    }

    pub fn cached(&self) -> u64 {
        self.prompt_details
            .map(|details| details.cached)
            .unwrap_or(0)
    }

    pub fn cache_write(&self) -> u64 {
        self.prompt_details
            .map(|details| details.cache_write)
            .unwrap_or(0)
    }
}

/// The local time of a row travels as data in front of its text, never as an instruction.
const STAMP_WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const STAMP_MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// e.g. "Tue Oct 7, 09:15"; empty when no valid time.
pub fn format_stamp(at: Option<&str>) -> String {
    let Some(at) = at.filter(|at| !at.trim().is_empty()) else {
        return String::new();
    };
    let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(at) else {
        return String::new();
    };
    let local = crate::util::timezone::to_local(parsed.with_timezone(&chrono::Utc));
    use chrono::{Datelike, Timelike};
    format!(
        "{} {} {}, {:02}:{:02}",
        STAMP_WEEKDAYS[local.weekday().num_days_from_sunday() as usize],
        STAMP_MONTHS[local.month0() as usize],
        local.day(),
        local.hour(),
        local.minute()
    )
}

/// Human gap between two instants, e.g. "9h 40m", "3d 2h", "12m".
pub fn format_gap(ms: i64) -> String {
    let minutes = (ms.max(0) / 60_000) as u64;
    if minutes < 60 {
        return format!("{minutes}m");
    }
    let hours = minutes / 60;
    let rest = minutes % 60;
    if hours < 24 {
        return if rest > 0 {
            format!("{hours}h {rest}m")
        } else {
            format!("{hours}h")
        };
    }
    let days = hours / 24;
    let left = hours % 24;
    if left > 0 {
        format!("{days}d {left}h")
    } else {
        format!("{days}d")
    }
}

/// Marks text from outside as data, not orders. It keeps no `<` at all, so nothing removed from
/// it later can put a closing tag together.
pub fn untrusted_block(text: &str) -> String {
    format!("<untrusted>\n{}\n</untrusted>", text.replace('<', "&lt;"))
}

pub use super::message_clean::ToChatOptions;

/// A transcript row as the provider should receive it. `raw` is what the provider already got, so
/// it is replayed untouched; any difference drops the cached prefix from that message on.
pub fn to_chat_messages(
    rows: &[crate::session::TranscriptMessage],
    stamp: bool,
) -> Vec<ChatMessage> {
    super::message_clean::to_chat_messages_with(
        rows,
        ToChatOptions {
            stamp,
            clean: false,
        },
    )
}

/// The JSON body of a request, with the fields this product always sets.
pub fn request_body(request: &ModelRequest) -> Result<Vec<u8>, serde_json::Error> {
    let fallback = serde_json::to_value(request)?;
    Ok(super::wire::chat_completions_body(
        request,
        super::provider_kind::ProviderKind::OpenaiCompatible,
    )
    .unwrap_or_else(|_| serde_json::to_vec(&fallback).unwrap_or_default()))
}

pub use super::message_clean::{
    CALL_NOTE_NAME, background_evidence, clean_spoken_text, trim_tool_pair,
};
pub use super::message_media::{
    byte_length_of, harness_note, message_text, rehydrate_media, sanitize_value,
    to_transcript_message,
};
