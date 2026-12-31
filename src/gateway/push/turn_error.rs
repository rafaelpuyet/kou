//! Turn failures told to the person: a short redacted line, a stable code and available actions.
use std::sync::LazyLock;

use kou_protocol::{TurnErrorAction, TurnErrorCode};
use regex::Regex;

use super::approval_details::redact;

#[derive(Debug, Clone, PartialEq)]
pub struct TurnErrorInfo {
    pub code: TurnErrorCode,
    pub message: String,
    pub retryable: bool,
    pub actions: Vec<TurnErrorAction>,
    pub profile_failure: bool,
}

struct Matcher {
    code: TurnErrorCode,
    pattern: Regex,
}

static MATCHERS: LazyLock<Vec<Matcher>> = LazyLock::new(|| {
    [
        (
            TurnErrorCode::Timeout,
            r"(?i)timeout|timed out|etimedout|no activity|sin actividad",
        ),
        (
            TurnErrorCode::Auth,
            r"(?i)\b(?:401|403)\b|unauthorized|authentication|invalid api key|incorrect api key|api_key_expired",
        ),
        (
            TurnErrorCode::RateLimit,
            r"(?i)\b429\b|rate limit|too many requests|usage limit|quota|freeusagelimit",
        ),
        (
            TurnErrorCode::Network,
            r"(?i)econnreset|econnrefused|enotfound|eai_again|fetch failed|cannot connect|network|socket hang ?up|getaddrinfo",
        ),
        (
            TurnErrorCode::Model,
            r"(?i)no model|model not found|unknown model|invalid model|model .*(?:not|does not) exist",
        ),
        (
            TurnErrorCode::Server,
            r"(?i)\b5\d{2}\b|internal server error|bad gateway|service unavailable|overloaded|server error|upstream",
        ),
    ]
    .into_iter()
    .map(|(code, pattern)| Matcher {
        code,
        pattern: Regex::new(pattern).expect("turn error matcher"),
    })
    .collect()
});

fn default_message(code: TurnErrorCode) -> &'static str {
    match code {
        TurnErrorCode::Timeout => "The server took too long to respond.",
        TurnErrorCode::Network => "Could not connect to the server.",
        TurnErrorCode::Auth => "The provider rejected the credential.",
        TurnErrorCode::RateLimit => "The provider reached its usage limit.",
        TurnErrorCode::Model => "The configured model is not available.",
        TurnErrorCode::Server => "The model provider failed with a server error.",
        TurnErrorCode::Unknown | TurnErrorCode::FreeModel => "The turn could not be completed.",
    }
}

fn build(code: TurnErrorCode, message: Option<String>) -> TurnErrorInfo {
    let retryable = matches!(
        code,
        TurnErrorCode::Timeout
            | TurnErrorCode::Network
            | TurnErrorCode::RateLimit
            | TurnErrorCode::Server
    );
    let actions = if matches!(code, TurnErrorCode::Auth | TurnErrorCode::Model) {
        vec![TurnErrorAction::Model]
    } else {
        vec![TurnErrorAction::Retry, TurnErrorAction::Model]
    };
    TurnErrorInfo {
        code,
        message: message.unwrap_or_else(|| default_message(code).to_owned()),
        retryable,
        actions,
        profile_failure: false,
    }
}

fn provider_text(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed)
        && let Some(message) = value
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
    {
        return message.chars().take(300).collect();
    }
    trimmed.chars().take(300).collect()
}

fn short_provider_text(text: &str) -> String {
    let cleaned = redact(text);
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed
        .chars()
        .take(135)
        .collect::<String>()
        .trim()
        .to_owned()
}

pub fn classify_turn_error_text(text: &str) -> TurnErrorInfo {
    let raw = text.trim();
    let message = short_provider_text(&provider_text(raw));
    let chosen = MATCHERS
        .iter()
        .find(|matcher| matcher.pattern.is_match(raw))
        .map(|matcher| matcher.code)
        .unwrap_or(TurnErrorCode::Unknown);
    build(chosen, (!message.is_empty()).then_some(message))
}

/// Classifies an already typed provider error code without re-parsing its message.
pub fn classify_turn_error_parts(code: TurnErrorCode, message: &str) -> TurnErrorInfo {
    let message = short_provider_text(message);
    build(code, (!message.is_empty()).then_some(message))
}
