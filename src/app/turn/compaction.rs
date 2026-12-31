//! Turn compaction checks that keep their future `Send`: token estimate, tail selection and
//! summary persistence through the session store.
use serde_json::Value;

use crate::llm::messages::{ChatMessage, to_chat_messages};
use crate::llm::relay_session::with_provider_session_key;
use crate::session::token_estimate::EstimableMessage;
use crate::session::{
    MAX_SUMMARY_CHARS, SessionStore, Summarizer, SummaryContext, SummaryReplay, TranscriptMessage,
    TranscriptRole, build_structured_summary, compaction_limit_with, estimate_messages_tokens,
    estimate_tokens, estimate_tools_tokens, tail_start_by_tokens, token_tail_budget,
};

use super::context::ChosenModel;
use super::run_state::LastRequest;

const MIN_TAIL_SIZE: usize = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PreflightOutcome {
    pub compacted: bool,
    pub cursor: Option<i64>,
}

fn merge_previous(previous: &str, body: &str) -> String {
    let previous = previous.trim();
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

async fn summarize_and_save(
    store: &SessionStore,
    agent_id: &str,
    from: i64,
    span: &[TranscriptMessage],
    summarizer: Option<&dyn Summarizer>,
    context: SummaryContext,
) -> Option<i64> {
    let previous = store.summary_body(agent_id).ok()?;
    let summary = match summarizer {
        None => merge_previous(&previous, &build_structured_summary(span)),
        Some(summarizer) => match with_provider_session_key(
            format!("chat:{agent_id}"),
            summarizer.summarize(span.to_vec(), previous, context),
        )
        .await
        {
            Ok(text) if !text.trim().is_empty() => text,
            _ => {
                crate::log_warn!(
                    "[compact] summary failed for {agent_id}; the history stays whole"
                );
                return None;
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
    store.save_summary(agent_id, &body, to).ok()?;
    crate::log_info!(
        "[compact] covered {from}→{to}, summary {} chars",
        body.chars().count()
    );
    Some(to)
}

pub(crate) struct CompactionInput<'a> {
    pub store: &'a SessionStore,
    pub agent_id: &'a str,
    pub system: &'a str,
    pub summary: &'a str,
    pub chosen: &'a ChosenModel,
    pub last_request: Option<LastRequest>,
    pub messages: &'a [EstimableMessage],
    pub tools: &'a Value,
    pub window: u64,
    pub threshold: f64,
    pub summarizer: Option<&'a dyn Summarizer>,
}

fn summary_context(
    chosen: &ChosenModel,
    last: Option<LastRequest>,
    span: &[TranscriptMessage],
) -> SummaryContext {
    let mut context = SummaryContext {
        model: chosen.model.clone(),
        fallback: chosen.fallback.clone(),
        replay: None,
    };
    if let Some(last) = last
        && (last.compacted || span.len() <= last.history_rows)
    {
        // A run summarized midway already condensed the span: its last request covers all of it.
        let span_length = if last.compacted {
            last.request
                .messages
                .iter()
                .filter(|message| !matches!(message, ChatMessage::System { .. }))
                .count()
        } else {
            to_chat_messages(span, true).len()
        };
        context.model = last.model;
        context.replay = Some(SummaryReplay {
            request: last.request,
            context_window: last.context_window,
            span_length,
        });
    }
    context
}

/// Compacts the oldest pending span when the turn prompt reaches the threshold.
pub(crate) async fn check_compaction(input: CompactionInput<'_>) -> PreflightOutcome {
    let skipped = PreflightOutcome {
        compacted: false,
        cursor: None,
    };
    let system = if input.summary.trim().is_empty() {
        input.system.to_owned()
    } else {
        format!("{}\n\n{}", input.system, input.summary.trim())
    };
    let usage = estimate_tokens(&system)
        + estimate_messages_tokens(input.messages)
        + estimate_tools_tokens(Some(input.tools));
    if usage < compaction_limit_with(input.window, Some(input.threshold)) as usize {
        return skipped;
    }
    let Ok(meta) = input.store.meta(input.agent_id) else {
        return skipped;
    };
    let from = meta.cursor.max(0);
    let Ok(pending) = input.store.load_transcript_from(input.agent_id, from) else {
        return skipped;
    };
    let reserved = estimate_tokens(&system) + estimate_tools_tokens(Some(input.tools));
    let mut cut = tail_start_by_tokens(&pending, token_tail_budget(Some(input.window), reserved));
    if pending.len() <= MIN_TAIL_SIZE || cut >= pending.len() {
        return skipped;
    }
    while cut < pending.len().saturating_sub(MIN_TAIL_SIZE)
        && pending[cut].role == TranscriptRole::Tool
    {
        cut += 1;
    }
    let middle = pending[..cut].to_vec();
    if middle.is_empty() {
        return skipped;
    }
    let context = summary_context(input.chosen, input.last_request, &middle);
    match summarize_and_save(
        input.store,
        input.agent_id,
        from,
        &middle,
        input.summarizer,
        context,
    )
    .await
    {
        Some(to) => PreflightOutcome {
            compacted: true,
            cursor: Some(to),
        },
        None => skipped,
    }
}
