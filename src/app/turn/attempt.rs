//! One attempt of a turn: model step, tool calls, continuation and truncation handling.

use kou_protocol::{ProgressOutcome, TurnPhase};

use crate::gateway::call::channel::{VOICE_NAME, VoiceChannel};
use crate::gateway::push::turn_liveness::TurnLiveness;
use crate::gateway::turn::TurnRequest;
use crate::llm::loop_bounds::{CONTINUATION_NUDGE, EMPTY_TOOL_RESPONSE_NUDGE};
use crate::llm::message_media::{harness_note, to_transcript_message};
use crate::llm::messages::ChatMessage;
use crate::llm::resume::resume_messages;
use crate::llm::stream::{StreamError, Transport};
use crate::session::TranscriptMessage;

use super::checkpoint::TurnCheckpointSink;
use super::context::{TurnCancellation, TurnObserver};
use super::delivery::TurnDelivery;
use super::engine::{TurnEngine, TurnResume, messages_to_values};
use super::errors::TurnFailure;
use super::events;

pub(crate) use super::run_state::{RunOutput, RunState};

pub(crate) struct Run<'a, T: Transport> {
    pub engine: &'a TurnEngine<T>,
    pub turn: &'a TurnRequest,
    pub turn_id: &'a str,
    pub cancel: &'a TurnCancellation,
    pub liveness: &'a TurnLiveness,
    pub observer: Option<&'a dyn TurnObserver>,
    pub delivery: &'a dyn TurnDelivery,
    pub call: bool,
    pub voice: Option<&'a VoiceChannel>,
    pub checkpoint: Option<&'a dyn TurnCheckpointSink>,
    pub state: RunState,
    pub pending: Vec<TranscriptMessage>,
    pub summary: String,
    pub agent_id: String,
    pub user_when: Option<String>,
}

pub(crate) enum AttemptFailure {
    Provider(StreamError),
    Cancelled(TurnFailure),
    Fatal(TurnFailure),
}

pub(crate) struct AttemptOutcome {
    pub text: String,
    pub limit: bool,
}

impl<'a, T: Transport> Run<'a, T> {
    pub(crate) fn apply_resume(&mut self, resume: TurnResume) {
        let base = crate::llm::message_media::strip_unsupported_chat_media(
            &resume.messages,
            Some(&self.state.chosen.capabilities),
        );
        let rebuilt = resume_messages(&base, &resume.calls);
        let appended = rebuilt[base.len()..].to_vec();
        if !appended.is_empty() {
            self.report_messages(&appended);
        }
        self.state.messages = rebuilt;
        self.state.start_length = self.state.messages.len();
    }

    pub(crate) fn report_messages(&mut self, messages: &[ChatMessage]) {
        let rows: Vec<TranscriptMessage> = messages.iter().map(to_transcript_message).collect();
        self.report_rows(rows);
    }

    pub(crate) fn report_rows(&mut self, mut rows: Vec<TranscriptMessage>) {
        if !self.engine.options.subagent {
            rows = crate::tools::strip_silent_messages(&rows);
        }
        if rows.is_empty() {
            return;
        }
        if self.in_call() {
            for row in &mut rows {
                row.name = Some(VOICE_NAME.to_owned());
            }
        }
        let _ = self
            .turn
            .sessions
            .append_messages(&self.turn.session_id, &rows);
        self.state.transcript_rows.extend(rows);
    }

    pub(crate) fn note(&mut self, text: &str) {
        let same = matches!(
            self.state.messages.last(),
            Some(ChatMessage::User { content }) if content.text() == text
        );
        if same {
            return;
        }
        self.state.messages.push(ChatMessage::user(text));
        self.report_rows(vec![harness_note(text)]);
    }

    pub(crate) fn emit_phase(&mut self, mut phase: TurnPhase, mut detail: Option<&str>) {
        if phase == TurnPhase::Thinking && self.state.retry_role.is_some() {
            return;
        }
        if self.cancel.is_cancelled() {
            return;
        }
        if phase == TurnPhase::Tool && detail == Some("delegate_task") {
            phase = TurnPhase::Subagent;
            detail = None;
        } else if matches!(phase, TurnPhase::Tool | TurnPhase::Retrying) {
            let valid = detail.is_some_and(|name| {
                !name.is_empty()
                    && name
                        .chars()
                        .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
            });
            if !valid {
                detail = None;
            }
        } else {
            detail = None;
        }
        let key = (phase, detail.map(str::to_owned));
        if self.state.last_phase.as_ref() == Some(&key) {
            return;
        }
        self.state.last_phase = Some(key);
        if let Some(observer) = self.observer {
            observer.on_phase(phase, detail);
        }
        if !self.turn.internal() {
            let _ = events::phase(self.turn, self.turn_id, phase, detail);
        }
    }

    pub(crate) fn emit_progress(&self, tool: &str, detail: &str, outcome: Option<ProgressOutcome>) {
        let routine = matches!(
            outcome,
            Some(
                ProgressOutcome::RoutineCreated
                    | ProgressOutcome::RoutineEdited
                    | ProgressOutcome::RoutinePaused
                    | ProgressOutcome::RoutineResumed
                    | ProgressOutcome::RoutineDeleted
            )
        );
        // A change to a routine is a card of the chat, also during a call.
        if let Some(voice) = self.voice.filter(|voice| voice.connected() && !routine) {
            voice.progress(tool, detail);
            return;
        }
        if self.turn.internal() && !self.turn.opened_by_call() {
            return;
        }
        let _ = events::progress(self.turn, tool, detail, outcome);
    }

    pub(crate) fn touch_activity(&self) {
        self.liveness.touch();
        if let Some(observer) = self.observer {
            observer.on_activity();
        }
    }

    pub(crate) fn out_of_rounds(&self) -> bool {
        self.state.rounds >= self.state.max_rounds
    }

    pub(crate) fn in_call(&self) -> bool {
        self.voice.is_some_and(VoiceChannel::connected)
    }

    pub(crate) fn closed(&self) -> bool {
        self.state.delivery.closed() || self.voice.is_some_and(VoiceChannel::ending)
    }

    pub(crate) async fn run_attempt(
        &mut self,
        model: &str,
        is_fallback: bool,
        is_retry: bool,
    ) -> Result<AttemptOutcome, AttemptFailure> {
        if self.out_of_rounds() {
            return Err(AttemptFailure::Fatal(TurnFailure::from_text(
                "The turn reached its round limit.",
                false,
            )));
        }
        self.state.media_limit = crate::llm::request_size::MAX_MEDIA_BYTES;
        let provider = match self.engine.resolve_provider(model) {
            Ok(provider) => provider,
            Err(error) => return Err(AttemptFailure::Provider(error)),
        };
        crate::log_info!("[llm] {}/{}", provider.name, provider.model_id);
        self.state.retry_role =
            is_retry.then_some(if is_fallback { "fallback" } else { "primary" });
        if is_retry {
            let role = self.state.retry_role.unwrap_or("primary");
            self.emit_phase(TurnPhase::Retrying, Some(role));
        }
        if self.state.active_model != model {
            let window = self.state.chosen.window_for(
                model,
                self.engine.context_window.as_ref(),
                &self.engine.cwd,
            );
            let backup_system = self.engine.system_for(model, &self.agent_id, window, true);
            let history = self.engine.history_for(
                &self.pending,
                &backup_system,
                &self.summary,
                window,
                self.call,
                Some(&self.state.chosen.capabilities),
            );
            let prompt = super::context::prompt_for(
                &backup_system,
                &self.summary,
                history,
                &self.turn.text,
                self.user_when.clone(),
                (!self.state.user_media.is_empty()).then_some(self.state.user_media.clone()),
            );
            let extra = if self.state.start_length <= self.state.messages.len() {
                self.state.messages[self.state.start_length..].to_vec()
            } else {
                Vec::new()
            };
            let base = if self.state.compacted {
                Vec::new()
            } else {
                prompt.messages
            };
            let base_len = base.len();
            let mut messages = base;
            messages.extend(extra);
            self.state.messages = messages;
            self.state.start_length = base_len;
            self.state.active_model = model.to_owned();
            self.state.active_system = prompt.system;
            self.state.context_window = window;
        }
        if is_retry && self.state.messages.len() > self.state.start_length {
            let instruction = if self.engine.options.subagent {
                super::continuation::RETRY_WORKER_INSTRUCTION
            } else {
                super::continuation::RETRY_CONTINUE_INSTRUCTION
            };
            self.note(instruction);
        }
        let notice = (is_fallback && !self.engine.options.subagent)
            .then_some(crate::llm::fallback::FALLBACK_NOTICE_INSTRUCTION);
        let run_system = super::context::join_system(
            &[self.engine.options.system_suffix.as_deref(), notice],
            &self.state.active_system,
        );
        let reasoning = self.state.chosen.reasoning_for(is_fallback);
        let tools = self.engine.tool_definitions();
        let mut last_text = String::new();

        loop {
            if self.closed() {
                return Ok(AttemptOutcome {
                    text: last_text,
                    limit: false,
                });
            }
            if self.out_of_rounds() {
                return self
                    .close_at_limit(&provider, &run_system, reasoning, &tools)
                    .await;
            }
            self.state.rounds += 1;
            if let Some(checkpoint) = self.checkpoint {
                let _ = checkpoint.model_call(messages_to_values(&self.state.messages));
            }
            self.emit_phase(TurnPhase::Thinking, None);
            let outcome = self
                .stream_round_with_media(&provider, model, &run_system, reasoning, &tools)
                .await?;
            self.state.turn_output_tokens += outcome.usage.output;
            if let Some(observer) = self.observer {
                observer.usage(outcome.usage.input, outcome.usage.output);
            }
            if outcome
                .finish_reason
                .as_deref()
                .is_some_and(crate::llm::truncation::is_content_filter)
            {
                return Err(AttemptFailure::Provider(StreamError::fatal(
                    kou_protocol::TurnErrorCode::Model,
                    "llm response withheld by the provider content filter",
                )));
            }
            let outcome = self
                .complete_truncation(outcome, &provider, &run_system, reasoning, &tools)
                .await?;
            let text = outcome.text.clone();
            let mut tool_calls = outcome.tool_calls.clone();
            self.engine.normalize_tool_calls(&mut tool_calls);
            let reasoning_content =
                (!outcome.reasoning.is_empty()).then(|| outcome.reasoning.clone());
            if tool_calls.is_empty() {
                let assistant = ChatMessage::Assistant {
                    content: Some(text.clone()),
                    tool_calls: None,
                    reasoning_content,
                };
                self.state.messages.push(assistant.clone());
                self.report_messages(&[assistant]);
                let mut result_text = text;
                if result_text.trim().is_empty()
                    && !self.state.attempt_used.is_empty()
                    && !self.closed()
                    && !self.out_of_rounds()
                    && !self.engine.options.subagent
                {
                    match self
                        .continue_with(
                            &provider,
                            &run_system,
                            reasoning,
                            &tools,
                            EMPTY_TOOL_RESPONSE_NUDGE,
                        )
                        .await
                    {
                        Ok(continued) => {
                            let trimmed = continued.trim();
                            if !trimmed.is_empty() {
                                result_text = trimmed.to_owned();
                            }
                        }
                        Err(AttemptFailure::Provider(_)) if self.out_of_rounds() => {}
                        Err(AttemptFailure::Provider(error)) => {
                            return Err(AttemptFailure::Provider(error));
                        }
                        Err(AttemptFailure::Cancelled(failure))
                        | Err(AttemptFailure::Fatal(failure)) => {
                            return Err(AttemptFailure::Cancelled(failure));
                        }
                    }
                }
                last_text = result_text;
                if !self.engine.options.subagent
                    && !self.closed()
                    && !self.state.delivery.attempted
                    && !self.out_of_rounds()
                    && self.state.continuations.used < self.state.continuations.max
                {
                    self.state.continuations.used += 1;
                    self.note(CONTINUATION_NUDGE);
                    continue;
                }
                return Ok(AttemptOutcome {
                    text: last_text,
                    limit: false,
                });
            }
            let assistant = ChatMessage::Assistant {
                content: (!text.is_empty()).then_some(text.clone()),
                tool_calls: Some(tool_calls.clone()),
                reasoning_content,
            };
            self.state.messages.push(assistant.clone());
            for call in &tool_calls {
                let name = call.function.name.clone();
                if !self.state.used_tools.contains(&name) {
                    self.state.used_tools.push(name.clone());
                }
                if !self.state.attempt_used.contains(&name) {
                    self.state.attempt_used.push(name);
                }
            }
            let tool_rows = match self.execute_tool_calls(&tool_calls).await {
                Ok(rows) => rows,
                Err(failure) => return Err(AttemptFailure::Cancelled(failure)),
            };
            let mut batch = Vec::with_capacity(tool_rows.len() + 1);
            batch.push(assistant);
            batch.extend(tool_rows);
            self.report_messages(&batch);
            if self.closed() {
                return Ok(AttemptOutcome {
                    text: text.clone(),
                    limit: false,
                });
            }
            if let Err(failure) = self.maybe_compact(&provider, &tools, outcome.usage).await {
                return Err(AttemptFailure::Cancelled(failure));
            }
        }
    }
}
