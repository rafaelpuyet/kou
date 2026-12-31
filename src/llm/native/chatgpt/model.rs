use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::Value;

use super::super::chatgpt_rpc::failure;
use super::super::client::NativeFailure;
use crate::llm::stream::StreamError;

pub(super) const MIN_VERSION: [u64; 3] = [0, 179, 0];

#[derive(Debug, Clone, Default)]
pub struct ChatgptOptions {
    pub program: Option<PathBuf>,
    /// Folder of the account; the person's own by default.
    pub home: Option<PathBuf>,
    /// Provider of the client, for a model that is not OpenAI's.
    pub provider: Option<String>,
    pub overrides: BTreeMap<String, String>,
}

pub(super) fn supported(version: &str) -> bool {
    let parts: Vec<u64> = version
        .split('.')
        .map(|part| part.trim().parse::<u64>().unwrap_or(0))
        .collect();
    let index = MIN_VERSION
        .iter()
        .enumerate()
        .find(|(at, min)| parts.get(*at).copied().unwrap_or(0) != **min)
        .map(|(at, _)| at);
    match index {
        None => true,
        Some(at) => parts.get(at).copied().unwrap_or(0) > MIN_VERSION[at],
    }
}

pub(super) fn turn_failure(error: &Value) -> StreamError {
    let info = error.get("codexErrorInfo");
    let (name, status) = match info {
        Some(Value::Object(map)) => {
            let (name, detail) = map
                .iter()
                .next()
                .map(|(key, detail)| (key.clone(), detail))
                .unwrap_or_else(|| ("other".to_owned(), &Value::Null));
            let status = detail.get("httpStatusCode").and_then(Value::as_u64);
            (name, status)
        }
        Some(Value::String(name)) => (name.clone(), None),
        _ => ("other".to_owned(), None),
    };
    let mut kind = NativeFailure::Failed;
    let spend = name.ends_with("SpendLimitExceeded");
    let limited = name == "usageLimitExceeded" || name == "sessionBudgetExceeded";
    let policy = name.contains("Policy")
        || name == "modelNotFound"
        || name == "badRequest"
        || name == "contextWindowExceeded"
        || name == "inferenceHookDenied";
    let overload = name == "serverOverloaded"
        || name == "rateLimitExceeded"
        || name == "policyCapacityUnavailable"
        || name == "flexUnavailable";
    if spend || limited {
        kind = NativeFailure::Limit;
    } else if name == "unauthorized" || status == Some(401) {
        kind = NativeFailure::SignedOut;
    } else if policy && name != "policyCapacityUnavailable" {
        kind = NativeFailure::NotAllowed;
    } else if status == Some(402) {
        kind = NativeFailure::Limit;
    } else if status == Some(403) {
        kind = NativeFailure::NotAllowed;
    } else if overload || status == Some(429) || status == Some(503) {
        kind = NativeFailure::Overloaded;
    }
    let status_text = status.map(|value| format!(" {value}")).unwrap_or_default();
    failure(
        kind,
        format!("ChatGPT could not answer ({name}{status_text})."),
    )
}

#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Counts {
    pub(super) input_tokens: u64,
    pub(super) cached_input_tokens: u64,
    pub(super) cache_write_input_tokens: u64,
    pub(super) output_tokens: u64,
    pub(super) reasoning_output_tokens: u64,
}

fn number_at(object: &Value, key: &str) -> u64 {
    object
        .get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value.round() as u64)
        .unwrap_or(0)
}

impl Counts {
    pub(super) fn from_value(value: &Value) -> Self {
        Counts {
            input_tokens: number_at(value, "inputTokens"),
            cached_input_tokens: number_at(value, "cachedInputTokens"),
            cache_write_input_tokens: number_at(value, "cacheWriteInputTokens"),
            output_tokens: number_at(value, "outputTokens"),
            reasoning_output_tokens: number_at(value, "reasoningOutputTokens"),
        }
    }

    pub(super) fn add(&mut self, other: Counts) {
        self.input_tokens += other.input_tokens;
        self.cached_input_tokens += other.cached_input_tokens;
        self.cache_write_input_tokens += other.cache_write_input_tokens;
        self.output_tokens += other.output_tokens;
        self.reasoning_output_tokens += other.reasoning_output_tokens;
    }
}
