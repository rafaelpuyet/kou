//! A cut answer is completed by retrying or continuing; both stop after four attempts and open
//! prose is delivered marked.
use std::future::Future;

use super::messages::ChatMessage;

pub const MAX_TRUNCATION_ATTEMPTS: usize = 4;
pub const TRUNCATION_OUTPUT_TOKENS_BASE: u64 = 8_192;
pub const TRUNCATED_MARKER: &str = "[response truncated: output token limit]";
pub const CONTINUE_AFTER_TRUNCATION: &str = "Your previous response was cut off by the output \
token limit. Continue exactly from where you stopped, without repeating what you already wrote and \
without restarting the answer.";

/// Doubles what the provider reported so the retry is always larger than the cut attempt.
pub fn next_truncation_budget(previous_output_tokens: Option<u64>) -> u32 {
    let observed = previous_output_tokens
        .filter(|value| *value > 0)
        .unwrap_or(0);
    let budget = TRUNCATION_OUTPUT_TOKENS_BASE.max(observed.saturating_mul(2));
    budget.min(u64::from(u32::MAX)) as u32
}

/// The provider withheld the answer: not truncation, not delivered.
pub fn is_content_filter(finish_reason: &str) -> bool {
    finish_reason == "content-filter"
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentFilterError;

impl std::fmt::Display for ContentFilterError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("llm response withheld by the provider content filter")
    }
}

impl std::error::Error for ContentFilterError {}

#[derive(Debug, Clone, PartialEq)]
pub struct TruncationAttempt {
    pub text: String,
    pub used: Vec<String>,
    pub generated: Vec<ChatMessage>,
    pub finish_reason: String,
    pub tool_activity: bool,
    pub output_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TruncationOutcome {
    pub text: String,
    pub used: Vec<String>,
    pub generated: Vec<ChatMessage>,
    pub truncated: bool,
}

fn marked(text: &str) -> String {
    if text.trim().is_empty() {
        text.to_owned()
    } else {
        format!("{text}\n\n{TRUNCATED_MARKER}")
    }
}

pub async fn resolve_truncation<FR, FC, FutR, FutC>(
    first: TruncationAttempt,
    should_stop: impl Fn() -> bool,
    mut retry_tool_call: FR,
    mut continue_text: FC,
) -> Result<TruncationOutcome, String>
where
    FR: FnMut(u32) -> FutR,
    FC: FnMut(&str) -> FutC,
    FutR: Future<Output = Result<TruncationAttempt, String>>,
    FutC: Future<Output = Result<TruncationAttempt, String>>,
{
    let mut last = first;
    let mut text = last.text.clone();
    let mut used: Vec<String> = Vec::new();
    for name in &last.used {
        if !used.contains(name) {
            used.push(name.clone());
        }
    }
    let mut generated = last.generated.clone();
    let mut attempt_index = 0usize;
    while last.finish_reason == "length"
        && attempt_index < MAX_TRUNCATION_ATTEMPTS
        && !should_stop()
    {
        let retry_tool = last.tool_activity;
        last = if retry_tool {
            let budget = next_truncation_budget(last.output_tokens);
            retry_tool_call(budget).await?
        } else {
            continue_text(&text).await?
        };
        for name in &last.used {
            if !used.contains(name) {
                used.push(name.clone());
            }
        }
        generated.extend(last.generated.clone());
        text = if retry_tool {
            last.text.clone()
        } else {
            format!("{text}{}", last.text)
        };
        attempt_index += 1;
    }
    let truncated = last.finish_reason == "length";
    Ok(TruncationOutcome {
        text: if truncated { marked(&text) } else { text },
        used,
        generated,
        truncated,
    })
}
