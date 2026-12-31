//! Compaction: token budget preflight, tail selection and summary persistence.
use std::panic::AssertUnwindSafe;

use super::context_window::compaction_limit_with;
use super::store::SessionStore;
use super::summary::Summarizer;
use super::token_estimate::EstimableMessage;
use super::types::{TranscriptMessage, TranscriptRole};

pub use super::context_window::{DEFAULT_CONTEXT_WINDOW, healthy_window, resolve_context_window};
pub use super::summary::{
    SUMMARY_SECTIONS, build_checkpoint_instruction, build_compaction_instruction,
    build_structured_summary, is_truncated_summary,
};
pub use super::token_estimate::{estimate_messages_tokens, estimate_tokens, estimate_tools_tokens};

const MIN_TAIL_SIZE: usize = 1;

pub type CompactedCallback = dyn Fn(&[TranscriptMessage]);

/// Hard cap on the saved body so an ever-growing summary cannot fill the context it frees.
pub const MAX_SUMMARY_CHARS: usize = 40_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactSkipReason {
    NoPending,
    SummaryFailed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompactResult {
    Ok {
        from: i64,
        to: i64,
    },
    Skipped {
        reason: CompactSkipReason,
        cursor: i64,
        detail: Option<String>,
    },
}

fn skipped(reason: CompactSkipReason, cursor: i64, detail: Option<String>) -> CompactResult {
    CompactResult::Skipped {
        reason,
        cursor,
        detail,
    }
}

fn merge_previous_summary(previous_summary: &str, body: &str) -> String {
    let previous = previous_summary.trim();
    if previous.is_empty() {
        body.to_owned()
    } else {
        format!("{previous}\n\n{body}")
    }
}

fn cap_summary(summary: &str) -> String {
    if summary.chars().count() > MAX_SUMMARY_CHARS {
        summary.chars().take(MAX_SUMMARY_CHARS).collect()
    } else {
        summary.to_owned()
    }
}

/// Lean tail mode: 2.5% of the window clamped to 10k-25k tokens, never above 20% of the window
/// and never exceeding the room left after the system prompt, summary and tools.
pub fn token_tail_budget(window_size: Option<u64>, reserved_tokens: usize) -> usize {
    let window = window_size
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_CONTEXT_WINDOW);
    let base = 25_000.0_f64.min((window as f64 * 0.025).floor().max(10_000.0));
    let room = (window as f64 * 0.9).floor() as i64 - reserved_tokens as i64;
    let cap = base.min((window as f64 * 0.2).floor()).min(room as f64);
    cap.max(20.0) as usize
}

/// Walks backward accumulating tokens until the budget and returns the tail start. The tail keeps
/// at least one trailing user message and never splits a tool round.
pub fn tail_start_by_tokens(pending: &[TranscriptMessage], budget_tokens: usize) -> usize {
    let mut acc = 0usize;
    let mut start = pending.len();
    let mut saw_user = false;
    for index in (0..pending.len()).rev() {
        start = index;
        let message = EstimableMessage::from(&pending[index]);
        acc += estimate_messages_tokens(std::slice::from_ref(&message));
        if pending[index].role == TranscriptRole::User {
            saw_user = true;
        }
        if acc >= budget_tokens && saw_user {
            break;
        }
    }
    // Never split a tool round: the tail must not start with an orphan tool result.
    while start < pending.len().saturating_sub(MIN_TAIL_SIZE)
        && pending[start].role == TranscriptRole::Tool
    {
        start += 1;
    }
    while start > 0 && pending[start].role == TranscriptRole::Tool {
        start -= 1;
    }
    start
}

fn notify_compacted(callback: Option<&CompactedCallback>, span: &[TranscriptMessage]) {
    let Some(callback) = callback else {
        return;
    };
    let _ = std::panic::catch_unwind(AssertUnwindSafe(|| callback(span)));
}

async fn summarize_and_save(
    store: &SessionStore,
    agent_id: &str,
    from: i64,
    span: &[TranscriptMessage],
    summarize: Option<&dyn Summarizer>,
    on_compacted: Option<&CompactedCallback>,
) -> CompactResult {
    let previous_summary = match store.summary_body(agent_id) {
        Ok(body) => body,
        Err(error) => {
            return skipped(
                CompactSkipReason::SummaryFailed,
                from,
                Some(error.to_string()),
            );
        }
    };
    let summary = match summarize {
        None => merge_previous_summary(&previous_summary, &build_structured_summary(span)),
        Some(summarizer) => match summarizer
            .summarize(span.to_vec(), previous_summary, Default::default())
            .await
        {
            Ok(text) if !text.trim().is_empty() => text,
            Ok(_) => {
                return skipped(
                    CompactSkipReason::SummaryFailed,
                    from,
                    Some("empty summary".to_owned()),
                );
            }
            Err(detail) => {
                return skipped(CompactSkipReason::SummaryFailed, from, Some(detail));
            }
        },
    };
    let capped = cap_summary(&summary);
    let to = from + span.len() as i64;
    let body = if capped.ends_with('\n') {
        capped
    } else {
        format!("{capped}\n")
    };
    if let Err(error) = store.save_summary(agent_id, &body, to) {
        return skipped(
            CompactSkipReason::SummaryFailed,
            from,
            Some(error.to_string()),
        );
    }
    notify_compacted(on_compacted, span);
    CompactResult::Ok { from, to }
}

struct MiddleDeps<'a> {
    agent_id: &'a str,
    window_size: Option<u64>,
    reserved_tokens: usize,
    summarize: Option<&'a dyn Summarizer>,
    on_compacted: Option<&'a CompactedCallback>,
}

async fn compact_middle(store: &SessionStore, deps: MiddleDeps<'_>) -> CompactResult {
    let meta = match store.meta(deps.agent_id) {
        Ok(meta) => meta,
        Err(error) => {
            return skipped(CompactSkipReason::SummaryFailed, 0, Some(error.to_string()));
        }
    };
    let from = meta.cursor.max(0);
    let pending = match store.load_transcript_from(deps.agent_id, from) {
        Ok(pending) => pending,
        Err(error) => {
            return skipped(
                CompactSkipReason::SummaryFailed,
                from,
                Some(error.to_string()),
            );
        }
    };
    let mut cut = tail_start_by_tokens(
        &pending,
        token_tail_budget(deps.window_size, deps.reserved_tokens),
    );
    if pending.len() <= MIN_TAIL_SIZE || cut >= pending.len() {
        return skipped(CompactSkipReason::NoPending, from, None);
    }
    while cut < pending.len().saturating_sub(MIN_TAIL_SIZE)
        && pending[cut].role == TranscriptRole::Tool
    {
        cut += 1;
    }
    let middle = pending[..cut].to_vec();
    if middle.is_empty() {
        return skipped(CompactSkipReason::NoPending, from, None);
    }
    summarize_and_save(
        store,
        deps.agent_id,
        from,
        &middle,
        deps.summarize,
        deps.on_compacted,
    )
    .await
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PreflightResult {
    pub compacted: bool,
    pub tokens_used: usize,
    pub window_size: u64,
    /// Cursor after this check; compaction advances it.
    pub cursor: Option<i64>,
}

pub struct PreflightDeps<'a> {
    pub agent_id: &'a str,
    pub system: &'a str,
    pub messages: &'a [EstimableMessage],
    pub tools: Option<&'a serde_json::Value>,
    pub window_size: Option<u64>,
    pub threshold: Option<f64>,
    pub summarize: Option<&'a dyn Summarizer>,
    pub on_compacted: Option<&'a CompactedCallback>,
}

impl<'a> PreflightDeps<'a> {
    pub fn new(agent_id: &'a str, system: &'a str) -> Self {
        PreflightDeps {
            agent_id,
            system,
            messages: &[],
            tools: None,
            window_size: None,
            threshold: None,
            summarize: None,
            on_compacted: None,
        }
    }

    pub fn with_window(mut self, window_size: u64) -> Self {
        self.window_size = Some(window_size);
        self
    }
}

/// Summarizes when usage reaches the compaction threshold; no error escapes this check.
pub async fn preflight_compaction(
    store: &SessionStore,
    deps: PreflightDeps<'_>,
) -> PreflightResult {
    let window_size = healthy_window(deps.window_size);
    let usage = estimate_tokens(deps.system)
        + estimate_messages_tokens(deps.messages)
        + estimate_tools_tokens(deps.tools);
    if usage < compaction_limit_with(window_size, deps.threshold) as usize {
        return PreflightResult {
            compacted: false,
            tokens_used: usage,
            window_size,
            cursor: None,
        };
    }
    let reserved = estimate_tokens(deps.system) + estimate_tools_tokens(deps.tools);
    let outcome = compact_middle(
        store,
        MiddleDeps {
            agent_id: deps.agent_id,
            window_size: Some(window_size),
            reserved_tokens: reserved,
            summarize: deps.summarize,
            on_compacted: deps.on_compacted,
        },
    )
    .await;
    match outcome {
        CompactResult::Ok { to, .. } => PreflightResult {
            compacted: true,
            tokens_used: usage,
            window_size,
            cursor: Some(to),
        },
        CompactResult::Skipped { .. } => PreflightResult {
            compacted: false,
            tokens_used: usage,
            window_size,
            cursor: None,
        },
    }
}
