use std::collections::BTreeMap;

use serde_json::Value;

use super::super::client::{NativeClientId, NativeFailure, NativeUsage, native_error};
use super::super::process::child_env_with;
use crate::llm::stream::StreamError;
pub(super) const READY_MS: u64 = 15_000;
pub(crate) const LEVELS: [&str; 4] = ["low", "medium", "high", "xhigh"];
pub(super) const OWN_TOOL: &str = "mcp_kou_";
pub(super) const INERT: [&str; 3] = ["manage_task", "list_resources", "read_resource"];
pub(super) const UNRESTRICTED: &str = "goal";
const KEPT: [&str; 9] = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
];
const SETTINGS: [(&str, &str); 2] = [
    ("AGY_CLI_DISABLE_AUTO_UPDATE", "true"),
    ("AGY_CLI_MODEL_API_MAX_RETRIES", "0"),
];

pub fn environment() -> BTreeMap<String, String> {
    let extra: BTreeMap<String, String> = SETTINGS
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect();
    child_env_with(&KEPT, extra)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct Tokens {
    pub(super) input_tokens: Option<u64>,
    pub(super) output_tokens: Option<u64>,
    pub(super) cached_read_tokens: Option<u64>,
    pub(super) cached_write_tokens: Option<u64>,
    pub(super) thought_tokens: Option<u64>,
}

pub(super) fn token_at(value: &Value, key: &str) -> Option<u64> {
    value
        .get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| value.round() as u64)
}

impl Tokens {
    pub(super) fn from_value(value: &Value) -> Self {
        Tokens {
            input_tokens: token_at(value, "inputTokens"),
            output_tokens: token_at(value, "outputTokens"),
            cached_read_tokens: token_at(value, "cachedReadTokens"),
            cached_write_tokens: token_at(value, "cachedWriteTokens"),
            thought_tokens: token_at(value, "thoughtTokens"),
        }
    }
}

fn diff(after: Option<u64>, before: Option<u64>) -> u64 {
    after.unwrap_or(0).saturating_sub(before.unwrap_or(0))
}

/// The client counts the whole turn; each model call reports what it added.
pub(super) fn usage_between(before: &Tokens, after: &Tokens) -> NativeUsage {
    let no_cache = diff(after.input_tokens, before.input_tokens);
    let output = diff(after.output_tokens, before.output_tokens);
    let cache_read = diff(after.cached_read_tokens, before.cached_read_tokens);
    let cache_write = diff(after.cached_write_tokens, before.cached_write_tokens);
    let reasoning = diff(after.thought_tokens, before.thought_tokens);
    NativeUsage {
        input_total: no_cache + cache_read + cache_write,
        input_no_cache: no_cache,
        cache_read,
        cache_write,
        output_total: output,
        output_text: Some(output.saturating_sub(reasoning)),
        output_reasoning: Some(reasoning),
    }
}

pub(super) fn failure_in(text: &str) -> Option<StreamError> {
    let pattern = regex::Regex::new(r"(?i)^\s*⚠ (?:agent executor error:|[^\n]*\bquota reached\b)")
        .expect("antigravity notice regex");
    if !pattern.is_match(text) {
        return None;
    }
    let status_pattern =
        regex::Regex::new(r"(?i)\b(?:error|code|status)\W{0,3}([45]\d\d)\b").expect("status regex");
    let status: u16 = status_pattern
        .captures(&text.replace("executor error", ""))
        .and_then(|captures| captures.get(1))
        .and_then(|found| found.as_str().parse().ok())
        .unwrap_or(0);
    let mut kind = NativeFailure::Failed;
    let lower = text.to_lowercase();
    let quota = lower.contains("resource_exhausted") || lower.contains("quota");
    if status == 429 || quota {
        kind = NativeFailure::Limit;
    } else if status == 401 || text.contains("UNAUTHENTICATED") {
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
    Some(native_error(
        NativeClientId::Antigravity,
        kind,
        format!("Antigravity could not answer{suffix}."),
    ))
}
