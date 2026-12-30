//! Captures token usage per model request and persists it into the local ledger, attributed to
//! the origin, session or routine that produced it.
use std::path::{Path, PathBuf};

use chrono::Utc;
use kou_protocol::TurnErrorCode;
use serde_json::Value;

use super::messages::TokenUsage;
use super::providers::ResolvedProvider;
use super::stream::{StreamError, StreamOutcome};
use crate::usage::{UsageEntry, UsageOrigin, UsageOutcome, append_usage, local_day_now};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CapturedTokens {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

impl CapturedTokens {
    pub const ZERO: CapturedTokens = CapturedTokens {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
    };

    pub fn from_token_usage(usage: &TokenUsage) -> Self {
        CapturedTokens {
            input_tokens: usage.input,
            output_tokens: usage.output,
            cache_read_tokens: usage.cached(),
            cache_write_tokens: usage.cache_write(),
        }
    }

    fn from_value(value: Option<&Value>) -> Self {
        let Some(Value::Object(record)) = value else {
            return CapturedTokens::ZERO;
        };
        let token = |value: Option<&Value>| -> u64 {
            match value {
                Some(Value::Number(number)) => number
                    .as_f64()
                    .filter(|number| number.is_finite() && *number > 0.0)
                    .map(|number| number.round() as u64)
                    .unwrap_or(0),
                _ => 0,
            }
        };
        let mut input = 0;
        let mut cache_read = 0;
        let mut cache_write = 0;
        if let Some(value) = record.get("inputTokens") {
            if value.is_number() {
                input = token(Some(value));
                cache_read = token(record.get("cachedInputTokens"));
            } else if value.is_object() {
                let nested = value.as_object().expect("object");
                let no_cache = token(nested.get("noCache"));
                cache_read = token(nested.get("cacheRead"));
                cache_write = token(nested.get("cacheWrite"));
                input = if nested.get("total").is_some_and(Value::is_number) {
                    token(nested.get("total"))
                } else {
                    no_cache + cache_read + cache_write
                };
            }
        }
        if cache_read == 0 {
            cache_read = token(record.get("cachedInputTokens"));
        }
        let output = match record.get("outputTokens") {
            Some(value) if value.is_number() => token(Some(value)),
            Some(value) if value.is_object() => token(value.get("total")),
            _ => 0,
        };
        CapturedTokens {
            input_tokens: input,
            output_tokens: output,
            cache_read_tokens: cache_read,
            cache_write_tokens: cache_write,
        }
    }

    pub fn from_raw(raw: &Value) -> Self {
        CapturedTokens::from_value(Some(raw))
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UsageScope {
    pub forced: Option<UsageOrigin>,
    pub session_id: Option<String>,
    pub chat_session_id: Option<String>,
    pub routine_name: Option<String>,
    pub worker: bool,
}

impl UsageScope {
    pub fn current() -> Option<Self> {
        crate::tools::current_run_scope().map(|scope| UsageScope {
            forced: scope.usage_origin,
            session_id: scope.session_id,
            chat_session_id: scope.chat_session_id,
            routine_name: scope.routine_name,
            worker: scope.worker,
        })
    }
}

/// Counts one request, also when its caller drops it before the answer arrives.
pub(super) struct UsageCount {
    context: UsageContext,
    scope: Option<UsageScope>,
    done: bool,
}

impl UsageCount {
    pub(super) fn new(data_dir: &Path, provider: &ResolvedProvider) -> Self {
        UsageCount {
            context: UsageContext {
                data_dir: data_dir.to_path_buf(),
                provider: provider.name.clone(),
                model_id: provider.model_id.clone(),
            },
            scope: UsageScope::current(),
            done: false,
        }
    }

    pub(super) fn finish(&mut self, result: &Result<StreamOutcome, StreamError>) {
        self.done = true;
        match result {
            Ok(outcome) if outcome.same_answer => {}
            Ok(outcome) => {
                capture_stream_outcome(&self.context, self.scope.as_ref(), outcome);
            }
            Err(error) => {
                capture_stream_error(&self.context, self.scope.as_ref(), error);
            }
        }
    }
}

impl Drop for UsageCount {
    fn drop(&mut self) {
        if !self.done {
            capture_aborted(&self.context, self.scope.as_ref());
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageAttribution {
    pub origin: UsageOrigin,
    pub session_id: Option<String>,
    pub routine_name: Option<String>,
}

fn trimmed(value: Option<&String>) -> Option<&str> {
    value
        .map(|text| text.trim())
        .filter(|text| !text.is_empty())
}

pub fn attribution(scope: Option<&UsageScope>) -> UsageAttribution {
    let Some(scope) = scope else {
        return UsageAttribution {
            origin: UsageOrigin::System,
            session_id: None,
            routine_name: None,
        };
    };
    if let Some(forced) = scope.forced {
        if forced == UsageOrigin::System {
            return UsageAttribution {
                origin: UsageOrigin::System,
                session_id: None,
                routine_name: None,
            };
        }
        if forced == UsageOrigin::Routine
            && let Some(name) = trimmed(scope.routine_name.as_ref())
        {
            return UsageAttribution {
                origin: UsageOrigin::Routine,
                session_id: None,
                routine_name: Some(name.to_owned()),
            };
        }
        if forced == UsageOrigin::Chat {
            let session = trimmed(scope.chat_session_id.as_ref())
                .or_else(|| trimmed(scope.session_id.as_ref()))
                .map(str::to_owned);
            return UsageAttribution {
                origin: UsageOrigin::Chat,
                session_id: session,
                routine_name: None,
            };
        }
        return UsageAttribution {
            origin: forced,
            session_id: None,
            routine_name: None,
        };
    }
    if scope.worker {
        return UsageAttribution {
            origin: UsageOrigin::Subagent,
            session_id: None,
            routine_name: None,
        };
    }
    if let Some(name) = trimmed(scope.routine_name.as_ref()) {
        return UsageAttribution {
            origin: UsageOrigin::Routine,
            session_id: None,
            routine_name: Some(name.to_owned()),
        };
    }
    if let Some(session) =
        trimmed(scope.chat_session_id.as_ref()).or_else(|| trimmed(scope.session_id.as_ref()))
    {
        return UsageAttribution {
            origin: UsageOrigin::Chat,
            session_id: Some(session.to_owned()),
            routine_name: None,
        };
    }
    UsageAttribution {
        origin: UsageOrigin::System,
        session_id: None,
        routine_name: None,
    }
}

pub fn classify_error(error: &StreamError) -> &'static str {
    let message = error.message.to_lowercase();
    let status = error.status;
    let has = |needles: &[&str]| needles.iter().any(|needle| message.contains(needle));
    if status == Some(401)
        || status == Some(403)
        || has(&[
            "unauthor",
            "forbidden",
            "authenticat",
            "api key",
            "invalid key",
            "invalid api",
        ])
    {
        return "auth";
    }
    if status == Some(429)
        || error.code == TurnErrorCode::RateLimit
        || has(&[
            "rate limit",
            "rate_limit",
            "rate-limit",
            "too many requests",
            "quota",
            "resource_exhausted",
        ])
    {
        return "rate_limit";
    }
    if error.code == TurnErrorCode::Timeout || has(&["timeout", "timed out", "deadline"]) {
        return "timeout";
    }
    if error.code == TurnErrorCode::Network
        || has(&[
            "econnrefused",
            "econnreset",
            "econnaborted",
            "enotfound",
            "etimedout",
            "ehostunreach",
            "network",
            "fetch failed",
            "socket",
        ])
    {
        return "network";
    }
    if matches!(status, Some(400) | Some(404) | Some(422))
        || error.code == TurnErrorCode::Model
        || has(&[
            "model",
            "context length",
            "context window",
            "invalid request",
            "unsupported",
        ])
    {
        return "model";
    }
    "unknown"
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageContext {
    pub data_dir: PathBuf,
    pub provider: String,
    pub model_id: String,
}

fn record_attempt(
    ctx: &UsageContext,
    attribution: &UsageAttribution,
    outcome: UsageOutcome,
    tokens: CapturedTokens,
    error: Option<&StreamError>,
) -> UsageEntry {
    let now = Utc::now();
    let entry = UsageEntry {
        at: now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        day: local_day_now(),
        origin: attribution.origin,
        session_id: attribution.session_id.clone(),
        routine_name: attribution.routine_name.clone(),
        provider: ctx.provider.clone(),
        model: ctx.model_id.clone(),
        outcome,
        error_class: (outcome != UsageOutcome::Ok && error.is_some())
            .then_some(error.map(classify_error).unwrap_or("unknown").to_owned()),
        input_tokens: tokens.input_tokens,
        output_tokens: tokens.output_tokens,
        cache_read_tokens: tokens.cache_read_tokens,
        cache_write_tokens: tokens.cache_write_tokens,
    };
    append_usage(&ctx.data_dir, &entry);
    entry
}

/// Records one ledger entry for a finished model request.
pub fn capture_usage(
    ctx: &UsageContext,
    scope: Option<&UsageScope>,
    outcome: UsageOutcome,
    tokens: CapturedTokens,
    error: Option<&StreamError>,
) -> UsageEntry {
    let attribution = attribution(scope);
    record_attempt(ctx, &attribution, outcome, tokens, error)
}

pub fn capture_stream_outcome(
    ctx: &UsageContext,
    scope: Option<&UsageScope>,
    outcome: &StreamOutcome,
) -> UsageEntry {
    let failed = outcome.finish_reason.as_deref() == Some("error");
    let usage_outcome = if failed {
        UsageOutcome::Error
    } else {
        UsageOutcome::Ok
    };
    capture_usage(
        ctx,
        scope,
        usage_outcome,
        CapturedTokens::from_token_usage(&outcome.usage),
        None,
    )
}

pub fn capture_stream_error(
    ctx: &UsageContext,
    scope: Option<&UsageScope>,
    error: &StreamError,
) -> UsageEntry {
    capture_usage(
        ctx,
        scope,
        UsageOutcome::Error,
        CapturedTokens::ZERO,
        Some(error),
    )
}

pub fn capture_aborted(ctx: &UsageContext, scope: Option<&UsageScope>) -> UsageEntry {
    capture_usage(
        ctx,
        scope,
        UsageOutcome::Aborted,
        CapturedTokens::ZERO,
        None,
    )
}

pub fn capture_token_usage(
    ctx: &UsageContext,
    scope: Option<&UsageScope>,
    usage: &TokenUsage,
) -> UsageEntry {
    capture_usage(
        ctx,
        scope,
        UsageOutcome::Ok,
        CapturedTokens::from_token_usage(usage),
        None,
    )
}
