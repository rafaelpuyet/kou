//! Token estimates for prompts, model messages and tool schemas.
use std::collections::HashMap;
use std::sync::LazyLock;
use std::sync::Mutex;

use serde_json::Value;

use super::types::TranscriptMessage;

const TOKEN_CACHE_MAX: usize = 500;

static TOKEN_CACHE: LazyLock<Mutex<HashMap<(usize, u32), usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn cheap_hash(text: &str) -> u32 {
    let mut hash: i32 = 0;
    for unit in text.encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(i32::from(unit));
    }
    hash as u32
}

/// Tokens of a text, remembered because the same prompt and tools are counted on every turn.
pub fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let length = text.encode_utf16().count();
    let key = (length, cheap_hash(text));
    if let Ok(cache) = TOKEN_CACHE.lock()
        && let Some(cached) = cache.get(&key)
    {
        return *cached;
    }
    let estimate = super::bpe::count_tokens(text);
    if let Ok(mut cache) = TOKEN_CACHE.lock() {
        if cache.len() >= TOKEN_CACHE_MAX {
            cache.clear();
        }
        cache.insert(key, estimate);
    }
    estimate
}

/// Missing or non-string values count as zero, as in the baseline.
pub fn estimate_tokens_opt(text: Option<&str>) -> usize {
    text.map(estimate_tokens).unwrap_or(0)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EstimableMessage {
    pub role: Option<String>,
    pub content: Option<String>,
    pub raw: Option<String>,
}

impl From<&TranscriptMessage> for EstimableMessage {
    fn from(message: &TranscriptMessage) -> Self {
        EstimableMessage {
            role: Some(message.role.as_str().to_owned()),
            content: Some(message.content.clone()),
            raw: message.raw.clone(),
        }
    }
}

pub fn estimate_messages_tokens(messages: &[EstimableMessage]) -> usize {
    let mut total = 0;
    for message in messages {
        if let Some(raw) = message.raw.as_deref().filter(|raw| !raw.is_empty()) {
            total += estimate_tokens(raw) + 4;
            continue;
        }
        let role = estimate_tokens_opt(message.role.as_deref());
        let content = message.content.as_deref().map(estimate_tokens).unwrap_or(0);
        total += role + content + 4;
    }
    total
}

/// Messages as a model receives them. Encoded media is charged as one marker per item.
pub fn estimate_model_tokens(messages: &[Value]) -> usize {
    messages
        .iter()
        .map(|message| {
            let sanitized = sanitize_media(message);
            serde_json::to_string(&sanitized)
                .map(|text| estimate_tokens(&text))
                .unwrap_or(0)
        })
        .sum()
}

fn sanitize_media(value: &Value) -> Value {
    match value {
        Value::String(text) => {
            let length = text.encode_utf16().count();
            let prefix: String = text.chars().take(2000).collect();
            if length > 20_000 && !prefix.chars().any(char::is_whitespace) {
                Value::String("[media]".to_owned())
            } else {
                value.clone()
            }
        }
        Value::Array(items) => Value::Array(items.iter().map(sanitize_media).collect()),
        Value::Object(map) => {
            if byte_object(map) {
                return Value::String("[media]".to_owned());
            }
            Value::Object(
                map.iter()
                    .map(|(key, item)| (key.clone(), sanitize_media(item)))
                    .collect(),
            )
        }
        other => other.clone(),
    }
}

fn byte_object(map: &serde_json::Map<String, Value>) -> bool {
    if map.len() < 32 {
        return false;
    }
    let mut index = 0usize;
    while index < map.len() {
        let Some(Value::Number(number)) = map.get(&index.to_string()) else {
            return false;
        };
        if number.as_u64().is_none_or(|byte| byte > 255) {
            return false;
        }
        index += 1;
    }
    true
}

fn schema_text(schema: &Value) -> String {
    match schema {
        Value::String(text) => text.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

pub fn estimate_tools_tokens(tools: Option<&Value>) -> usize {
    let Some(Value::Object(tools)) = tools else {
        return 0;
    };
    let mut total = 0;
    for tool in tools.values() {
        let Value::Object(record) = tool else {
            continue;
        };
        let description = record
            .get("description")
            .and_then(Value::as_str)
            .map(estimate_tokens)
            .unwrap_or(0);
        total += 80 + description;
        let schema = match record.get("inputSchema") {
            Some(Value::Null) | None => record.get("parameters"),
            Some(value) => Some(value),
        };
        if let Some(schema) = schema.filter(|value| !value.is_null()) {
            total += estimate_tokens(&schema_text(schema));
        }
    }
    total
}
