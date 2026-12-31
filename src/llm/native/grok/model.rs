use std::path::PathBuf;

use serde_json::Value;

use crate::llm::native::client::{NativeClientId, NativeFailure, NativeUsage, native_error};
use crate::llm::native::grok_home::USE_TOOL;
use crate::llm::stream::StreamError;
pub(super) const QUESTION_MS: u64 = 20_000;
pub(super) const SIGNED_IN: &str = "cached_token";
pub(super) const LEVELS: [&str; 4] = ["low", "medium", "high", "xhigh"];
pub(super) const HARMLESS: [&str; 2] = [USE_TOOL, "search_tool"];
pub(super) const TOGETHER_MS: u64 = 100;
pub(super) const PERIODS: [(&str, u64); 2] = [
    ("USAGE_PERIOD_TYPE_WEEKLY", 10_080),
    ("USAGE_PERIOD_TYPE_MONTHLY", 43_200),
];

#[derive(Debug, Clone, Default)]
pub struct GrokOptions {
    pub program: Option<PathBuf>,
}

pub(super) fn failure(kind: NativeFailure, message: impl Into<String>) -> StreamError {
    native_error(NativeClientId::Grok, kind, message)
}

pub(super) fn failure_for(status: u16) -> StreamError {
    let mut kind = NativeFailure::Failed;
    if status == 429 || status == 402 {
        kind = NativeFailure::Limit;
    } else if status == 401 {
        kind = NativeFailure::SignedOut;
    } else if status >= 500 {
        kind = NativeFailure::Overloaded;
    } else if status >= 400 {
        kind = NativeFailure::NotAllowed;
    }
    let suffix = if status > 0 {
        format!(" ({status})")
    } else {
        String::new()
    };
    failure(kind, format!("Grok could not answer{suffix}."))
}

pub(super) fn status_in(text: &str) -> u16 {
    let pattern = regex::Regex::new(r"\b(?:status |\()([45]\d\d)\b").expect("status regex");
    pattern
        .captures(text)
        .and_then(|captures| captures.get(1))
        .and_then(|found| found.as_str().parse().ok())
        .unwrap_or(0)
}

#[derive(Debug, Clone, Default)]
pub(super) struct Tokens {
    pub(super) input_tokens: u64,
    pub(super) output_tokens: u64,
    pub(super) cache_read_input_tokens: u64,
    pub(super) reasoning_tokens: u64,
}

pub(super) fn token_at(value: &Value, key: &str) -> u64 {
    value
        .get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value.round() as u64)
        .unwrap_or(0)
}

impl Tokens {
    pub(super) fn from_value(value: &Value) -> Self {
        Tokens {
            input_tokens: token_at(value, "input_tokens"),
            output_tokens: token_at(value, "output_tokens"),
            cache_read_input_tokens: token_at(value, "cache_read_input_tokens"),
            reasoning_tokens: token_at(value, "reasoning_tokens"),
        }
    }
}

pub(super) fn usage_of(calls: &[Tokens]) -> NativeUsage {
    let sum = |pick: fn(&Tokens) -> u64| calls.iter().map(pick).sum::<u64>();
    let input = sum(|tokens| tokens.input_tokens);
    let output = sum(|tokens| tokens.output_tokens);
    let cache_read = sum(|tokens| tokens.cache_read_input_tokens);
    let reasoning = sum(|tokens| tokens.reasoning_tokens);
    NativeUsage {
        // The client leaves what came from the cache out of its input.
        input_total: input + cache_read,
        input_no_cache: input,
        cache_read,
        cache_write: 0,
        output_total: output,
        output_text: Some(output.saturating_sub(reasoning)),
        output_reasoning: Some(reasoning),
    }
}

#[derive(Clone)]
pub(super) struct Call {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) input: Value,
    pub(super) taken: bool,
}

#[derive(Clone)]
pub(super) struct Written {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) input: String,
}
