//! Streaming, truncation, wrap-up and mid-run compaction helpers for a turn.
use std::future::Future;
use std::time::Duration;

use crate::llm::messages::{ChatMessage, ModelRequest, TokenUsage, ToolDefinition};
use crate::llm::providers::ResolvedProvider;
use crate::llm::stream::{StreamError, StreamEvent, StreamOutcome};
use crate::llm::truncation::{
    CONTINUE_AFTER_TRUNCATION, MAX_TRUNCATION_ATTEMPTS, TRUNCATED_MARKER, is_content_filter,
    next_truncation_budget,
};
use kou_protocol::TurnPhase;

use super::attempt::{AttemptFailure, AttemptOutcome, Run};
use super::context::request_with_system;
use super::errors::TurnFailure;

impl<'a, T: crate::llm::stream::Transport> Run<'a, T> {
    pub(crate) async fn wait_retry(&self, wait: u64) -> Result<(), TurnFailure> {
        if wait == 0 {
            return Ok(());
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(wait)) => Ok(()),
            _ = self.cancel.cancelled() => {
                Err(TurnFailure::cancelled(self.cancel.reason()))
            }
        }
    }

    pub(crate) async fn wait_or_cancel<F: Future>(
        &self,
        future: F,
    ) -> Result<F::Output, TurnFailure> {
        let mut future = std::pin::pin!(future);
        let inactivity = self.engine.options.inactivity_ms;
        let poll_ms = ((inactivity / 4).clamp(1, 15_000)) as u64;
        self.liveness.touch();
        loop {
            if self.cancel.is_cancelled() {
                return Err(TurnFailure::cancelled(self.cancel.reason()));
            }
            if let Some(error) = self.liveness.poll() {
                return Err(TurnFailure::inactivity(&error));
            }
            if inactivity <= 0 {
                tokio::select! {
                    biased;
                    _ = self.cancel.cancelled() => {
                        return Err(TurnFailure::cancelled(self.cancel.reason()));
                    }
                    output = future.as_mut() => return Ok(output),
                }
            } else {
                tokio::select! {
                    biased;
                    _ = self.cancel.cancelled() => {
                        return Err(TurnFailure::cancelled(self.cancel.reason()));
                    }
                    _ = tokio::time::sleep(Duration::from_millis(poll_ms)) => continue,
                    output = future.as_mut() => return Ok(output),
                }
            }
        }
    }

    pub(crate) async fn stream_step(
        &mut self,
        provider: &ResolvedProvider,
        request: &ModelRequest,
        max_tokens: Option<u32>,
    ) -> Result<Result<StreamOutcome, StreamError>, TurnFailure> {
        let observer = self.observer;
        let mut emit = |event: StreamEvent| match event {
            StreamEvent::Text(delta) => {
                if let Some(observer) = observer {
                    observer.on_text_delta(&delta);
                }
            }
            StreamEvent::Reasoning(delta) => {
                if let Some(observer) = observer {
                    observer.on_reasoning(&delta);
                }
            }
            StreamEvent::ToolCall(call) => {
                if let Some(observer) = observer {
                    observer.on_tool_call(&call.function.name);
                }
            }
            StreamEvent::Usage(_) => {}
        };
        self.model_call(provider, request, max_tokens, &mut emit)
            .await
    }

    pub(crate) async fn close_at_limit(
        &mut self,
        provider: &ResolvedProvider,
        run_system: &str,
        reasoning: Option<&str>,
        tools: &[ToolDefinition],
    ) -> Result<AttemptOutcome, AttemptFailure> {
        self.emit_phase(TurnPhase::Thinking, None);
        let mut request =
            request_with_system(provider, run_system, &self.state.messages, tools, reasoning);
        if !tools.is_empty() {
            request.tool_choice = Some("none".to_owned());
        }
        request.messages.push(ChatMessage::user(
            crate::llm::loop_bounds::MAX_ITERATIONS_SUMMARY_REQUEST,
        ));
        let result = match self.model_call(provider, &request, None, &mut |_| {}).await {
            Ok(result) => result,
            Err(failure) => return Err(AttemptFailure::Cancelled(failure)),
        };
        let mut text = "The turn reached its round limit.".to_owned();
        if let Ok(outcome) = result {
            self.state.turn_output_tokens += outcome.usage.output;
            let trimmed = outcome.text.trim();
            if !trimmed.is_empty() {
                text = trimmed.to_owned();
            }
        }
        let answer = ChatMessage::Assistant {
            content: Some(text.clone()),
            tool_calls: None,
            reasoning_content: None,
        };
        self.state.messages.push(answer.clone());
        self.report_messages(&[answer]);
        Ok(AttemptOutcome { text, limit: true })
    }

    pub(crate) async fn continue_with(
        &mut self,
        provider: &ResolvedProvider,
        run_system: &str,
        reasoning: Option<&str>,
        tools: &[ToolDefinition],
        nudge: &str,
    ) -> Result<String, AttemptFailure> {
        let mut request =
            request_with_system(provider, run_system, &self.state.messages, tools, reasoning);
        if !tools.is_empty() {
            request.tool_choice = Some("none".to_owned());
        }
        request.messages.push(ChatMessage::user(nudge));
        let outcome = match self.model_call(provider, &request, None, &mut |_| {}).await {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(error)) => return Err(AttemptFailure::Provider(error)),
            Err(failure) => return Err(AttemptFailure::Cancelled(failure)),
        };
        self.state.turn_output_tokens += outcome.usage.output;
        if !outcome.text.trim().is_empty() {
            let answer = ChatMessage::Assistant {
                content: Some(outcome.text.clone()),
                tool_calls: None,
                reasoning_content: (!outcome.reasoning.is_empty())
                    .then(|| outcome.reasoning.clone()),
            };
            self.note(nudge);
            self.state.messages.push(answer.clone());
            self.report_messages(&[answer]);
        }
        Ok(outcome.text)
    }

    pub(crate) async fn complete_truncation(
        &mut self,
        mut outcome: StreamOutcome,
        provider: &ResolvedProvider,
        run_system: &str,
        reasoning: Option<&str>,
        tools: &[ToolDefinition],
    ) -> Result<StreamOutcome, AttemptFailure> {
        let mut attempts = 0usize;
        while outcome.finish_reason.as_deref() == Some("length")
            && attempts < MAX_TRUNCATION_ATTEMPTS
            && !self.closed()
            && !self.out_of_rounds()
        {
            attempts += 1;
            if outcome.tool_calls.is_empty() {
                let mut call_messages = self.state.messages.clone();
                call_messages.push(ChatMessage::Assistant {
                    content: Some(outcome.text.clone()),
                    tool_calls: None,
                    reasoning_content: (!outcome.reasoning.is_empty())
                        .then(|| outcome.reasoning.clone()),
                });
                call_messages.push(ChatMessage::user(CONTINUE_AFTER_TRUNCATION));
                let request =
                    request_with_system(provider, run_system, &call_messages, tools, reasoning);
                let next = match self.stream_step(provider, &request, None).await {
                    Ok(Ok(next)) => next,
                    Ok(Err(error)) => return Err(AttemptFailure::Provider(error)),
                    Err(failure) => return Err(AttemptFailure::Cancelled(failure)),
                };
                self.state.turn_output_tokens += next.usage.output;
                if next.finish_reason.as_deref().is_some_and(is_content_filter) {
                    return Err(AttemptFailure::Provider(StreamError::fatal(
                        kou_protocol::TurnErrorCode::Model,
                        "llm response withheld by the provider content filter",
                    )));
                }
                outcome.text.push_str(&next.text);
                if !next.reasoning.is_empty() {
                    if !outcome.reasoning.is_empty() {
                        outcome.reasoning.push('\n');
                    }
                    outcome.reasoning.push_str(&next.reasoning);
                }
                outcome.finish_reason = next.finish_reason;
                outcome.tool_calls = next.tool_calls;
                if !outcome.tool_calls.is_empty() {
                    break;
                }
            } else {
                let budget = next_truncation_budget(Some(outcome.usage.output));
                let request = request_with_system(
                    provider,
                    run_system,
                    &self.state.messages,
                    tools,
                    reasoning,
                );
                let next = match self.stream_step(provider, &request, Some(budget)).await {
                    Ok(Ok(next)) => next,
                    Ok(Err(error)) => return Err(AttemptFailure::Provider(error)),
                    Err(failure) => return Err(AttemptFailure::Cancelled(failure)),
                };
                self.state.turn_output_tokens += next.usage.output;
                if next.finish_reason.as_deref().is_some_and(is_content_filter) {
                    return Err(AttemptFailure::Provider(StreamError::fatal(
                        kou_protocol::TurnErrorCode::Model,
                        "llm response withheld by the provider content filter",
                    )));
                }
                outcome = next;
            }
        }
        if outcome.finish_reason.as_deref() == Some("length") && !outcome.text.trim().is_empty() {
            outcome.text = format!("{}\n\n{}", outcome.text, TRUNCATED_MARKER);
        }
        Ok(outcome)
    }

    pub(crate) async fn maybe_compact(
        &mut self,
        provider: &ResolvedProvider,
        tools: &[ToolDefinition],
        usage: TokenUsage,
    ) -> Result<(), TurnFailure> {
        let mut transcript = Vec::with_capacity(self.state.messages.len() + 1);
        transcript.push(ChatMessage::system(&self.state.active_system));
        transcript.extend(self.state.messages.clone());
        let future = crate::llm::compaction::compact_transcript(
            &self.engine.transport,
            provider,
            &transcript,
            (!tools.is_empty()).then_some(tools),
            usage,
            Some(self.state.context_window),
        );
        if let Some(next) = self.wait_or_cancel(future).await? {
            let body = if matches!(next.first(), Some(ChatMessage::System { .. })) {
                next[1..].to_vec()
            } else {
                next
            };
            self.state.messages = body;
            self.state.compacted = true;
            self.state.start_length = 0;
        }
        Ok(())
    }
}
