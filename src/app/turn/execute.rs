//! Turn execution: preflight context, attempt loop and final delivery lifecycle.
use std::sync::Arc;

use kou_protocol::{TurnErrorCode, TurnPhase};
use serde_json::Value;

use crate::agent::system::invalidate_frozen_system;
use crate::gateway::push::turn_liveness::TurnLiveness;
use crate::gateway::turn::TurnRequest;
use crate::llm::loop_bounds::MAX_ITERATIONS_DEFAULT;
use crate::llm::messages::{format_stamp, sanitize_value};
use crate::llm::provider_main::UNKNOWN_MODEL_CAPABILITIES;
use crate::llm::stream::Transport;
use crate::session::token_estimate::EstimableMessage;
use crate::session::{TranscriptMessage, TranscriptRole};

use super::attempt::{Run, RunState};
use super::checkpoint::{StoreCheckpointSink, TurnCheckpointSink, checkpoint_state};
use super::compaction::check_compaction;
use super::context::{TurnCancellation, TurnOverrides, select_model};
use super::engine::{TurnEngine, TurnReport, TurnResume};
use super::errors::TurnFailure;

impl<T: Transport> TurnEngine<T> {
    pub(super) async fn run_inner(
        &self,
        turn: &TurnRequest,
        turn_id: &str,
        cancel: &TurnCancellation,
        liveness: &Arc<TurnLiveness>,
        resume: Option<TurnResume>,
        overrides: &TurnOverrides,
    ) -> Result<TurnReport, TurnFailure> {
        if cancel.is_cancelled() {
            return Err(TurnFailure::cancelled(cancel.reason()));
        }
        let agent_id = turn.session_id.clone();
        let requested = turn
            .sessions
            .session(&agent_id)
            .ok()
            .flatten()
            .and_then(|session| session.model_profile);
        let requested = overrides.profile.clone().or(requested);
        let mut chosen = select_model(
            &self.active_model_profiles(),
            &self.default_profile,
            requested.as_deref(),
        );
        chosen.capabilities = if chosen.model_error.is_some() {
            UNKNOWN_MODEL_CAPABILITIES
        } else {
            self.models
                .as_ref()
                .map(|models| models.capabilities_for(&chosen.model))
                .unwrap_or(UNKNOWN_MODEL_CAPABILITIES)
        };
        if let Some(error) = &chosen.model_error {
            return Err(TurnFailure::new(
                TurnErrorCode::Model,
                error.clone(),
                false,
                true,
            ));
        }
        let _ = turn.sessions.touch(&agent_id);
        let primary_window =
            chosen.window_for(&chosen.model, self.context_window.as_ref(), &self.cwd);
        let mut base_system = self.system_for(&chosen.model, &agent_id, primary_window, false);

        let transcript = turn
            .sessions
            .load_transcript(&agent_id)
            .map_err(|error| TurnFailure::from_text(error.to_string(), false))?;
        let meta = turn
            .sessions
            .meta(&agent_id)
            .map_err(|error| TurnFailure::from_text(error.to_string(), false))?;
        let stored_user_message = matches!(
            transcript.last(),
            Some(row)
                if row.role == TranscriptRole::User
                    && row.content.trim() == turn.text.trim()
        );
        let mut preflight_rows: Vec<TranscriptMessage> = transcript
            .iter()
            .skip(meta.cursor.max(0) as usize)
            .cloned()
            .collect();
        if !stored_user_message {
            preflight_rows.push(TranscriptMessage::new(
                TranscriptRole::User,
                turn.text.clone(),
            ));
        }
        let estimable: Vec<EstimableMessage> =
            preflight_rows.iter().map(EstimableMessage::from).collect();
        let tools = self.tools_estimate();
        let summary = turn.sessions.summary_body(&agent_id).unwrap_or_default();
        let preflight = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(TurnFailure::cancelled(cancel.reason())),
            outcome = check_compaction(super::compaction::CompactionInput {
                store: &turn.sessions,
                agent_id: &agent_id,
                system: &base_system,
                summary: &summary,
                chosen: &chosen,
                last_request: None,
                messages: &estimable,
                tools: &tools,
                window: primary_window,
                threshold: self.compaction_threshold(),
                summarizer: self.summarizer.as_ref().map(|value| value.as_ref()),
            }) => outcome,
        };
        let mut cursor = meta.cursor;
        if preflight.compacted {
            invalidate_frozen_system(&self.data_dir, Some(&agent_id));
            base_system = self.system_for(&chosen.model, &agent_id, primary_window, true);
            cursor = preflight.cursor.unwrap_or(meta.cursor);
            self.review_compacted(&agent_id).await;
        }
        let summary = turn.sessions.summary_body(&agent_id).unwrap_or_default();
        let mut pending = turn
            .sessions
            .load_transcript_from(&agent_id, cursor)
            .map_err(|error| TurnFailure::from_text(error.to_string(), false))?;
        let mut stored_user = None;
        let stored_last = matches!(
            pending.last(),
            Some(row)
                if row.role == TranscriptRole::User
                    && row.content.trim() == turn.text.trim()
        );
        if stored_last && let Some(last) = pending.pop() {
            stored_user = Some(last.content);
        }
        let history = self.history_for(
            &pending,
            &base_system,
            &summary,
            primary_window,
            overrides.call,
            Some(&chosen.capabilities),
        );
        let now = chrono::Utc::now();
        let now_iso = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let empty_history = history.is_empty();
        let user_when = if overrides.call {
            None
        } else if empty_history {
            let previous = crate::util::temporal::last_contact_at(&self.data_dir, &agent_id);
            Some(crate::util::temporal::opening_when(
                previous.as_deref(),
                now,
            ))
        } else {
            Some(format_stamp(Some(&now_iso))).filter(|value| !value.is_empty())
        };
        let user_text = if turn.user_message_id > 0 {
            format!("[msg:{}] {}", turn.user_message_id, turn.text)
        } else {
            turn.text.clone()
        };
        let user_media = if overrides.call {
            Vec::new()
        } else {
            crate::tools::media::user_media_content_parts(
                &self.data_dir,
                &turn.text,
                Some(&chosen.capabilities),
                None,
            )
        };
        let prompt = super::context::prompt_for(
            &base_system,
            &summary,
            history,
            &user_text,
            user_when.clone(),
            (!user_media.is_empty()).then_some(user_media.clone()),
        );
        let primary_system = prompt.system;
        let primary_messages = prompt.messages;
        if resume.is_none()
            && !overrides.call
            && let Some(user) = &stored_user
            && let Some(last) = primary_messages.last()
        {
            let value = serde_json::to_value(last).unwrap_or(Value::Null);
            let raw = serde_json::to_string(&sanitize_value(&value)).unwrap_or_default();
            let _ = turn.sessions.save_sent_user_message(&agent_id, user, &raw);
        }

        let resume_in_call = resume.as_ref().is_some_and(TurnResume::in_call);
        let resume_delivery = resume
            .as_ref()
            .map(TurnResume::delivery)
            .unwrap_or_default();
        let checkpoint_start = resume
            .as_ref()
            .and_then(|resume| resume.checkpoint.clone())
            .unwrap_or_else(|| checkpoint_state(turn, turn_id, self.options.subagent));
        let checkpoint = self.checkpoints.as_ref().map(|store| {
            Arc::new(
                StoreCheckpointSink::new(Arc::clone(store), checkpoint_start)
                    .with_voice(overrides.voice.clone()),
            )
        });
        if let Some(sink) = &checkpoint {
            let _ = sink.start();
        }
        let max_rounds = self.max_iterations.clamp(1, MAX_ITERATIONS_DEFAULT);
        let state = RunState {
            chosen: chosen.clone(),
            messages: primary_messages,
            active_model: chosen.model.clone(),
            active_system: primary_system,
            context_window: primary_window,
            compacted: false,
            turn_output_tokens: 0,
            used_tools: Vec::new(),
            attempt_used: Vec::new(),
            tool_failure: None,
            delivery: resume_delivery,
            rounds: 0,
            max_rounds,
            continuations: super::continuation::ContinuationBudget::new(
                self.options.max_continuations,
            ),
            start_length: 0,
            transcript_rows: Vec::new(),
            last_phase: Some((TurnPhase::Thinking, None)),
            retry_role: None,
            user_media,
            media_limit: crate::llm::request_size::MAX_MEDIA_BYTES,
            last_request: None,
        };
        let observer = overrides.observer.as_deref().or(self.observer.as_deref());
        let delivery = overrides
            .delivery
            .as_deref()
            .unwrap_or(self.delivery.as_ref());
        let mut run = Run {
            engine: self,
            turn,
            turn_id,
            cancel,
            liveness,
            observer,
            delivery,
            call: overrides.call,
            voice: overrides.voice.as_deref(),
            checkpoint: checkpoint
                .as_deref()
                .map(|sink| sink as &dyn super::checkpoint::TurnCheckpointSink),
            state,
            pending,
            summary,
            agent_id: agent_id.clone(),
            user_when,
        };
        run.state.start_length = run.state.messages.len();
        if let Some(resume) = resume.as_ref()
            && (resume.has_messages() || !resume.calls.is_empty())
        {
            run.apply_resume(resume.clone());
        }
        if resume_in_call {
            let ended = crate::gateway::call::call_mode::call_ended(
                "crash",
                &crate::gateway::call::call_mode::CallCut::default(),
            );
            let row = TranscriptMessage {
                role: TranscriptRole::User,
                content: ended.clone(),
                name: Some(crate::llm::message_clean::CALL_NOTE_NAME.to_owned()),
                at: None,
                raw: None,
            };
            let _ = turn.sessions.append_messages(&agent_id, &[row]);
            run.state
                .messages
                .push(crate::llm::messages::ChatMessage::user(ended));
        }
        let mut scope = crate::tools::current_run_scope().unwrap_or_default();
        scope.cancel = Some(cancel.clone());
        scope.voice = overrides.voice.clone();
        let waiting = Arc::clone(liveness);
        scope.call_waiting = Some(Arc::new(move |on| {
            if on {
                waiting.pause();
            } else {
                waiting.resume();
            }
        }));
        scope.session_id = Some(agent_id.clone());
        scope.model_profile = Some(chosen.profile.clone()).filter(|profile| !profile.is_empty());
        if !self.options.subagent || scope.chat_session_id.is_none() {
            scope.chat_session_id = Some(agent_id.clone());
        }
        if let Some(sink) = checkpoint.clone() {
            let disarm = sink.clone();
            scope.checkpoint_disarm = Some(Arc::new(move || {
                let _ = disarm.disarm();
            }));
            let arm = sink.clone();
            scope.checkpoint_arm = Some(Arc::new(move || {
                let _ = arm.arm();
            }));
        }
        let destination = scope.chat_session_id.clone().unwrap_or_default();
        let answered = crate::tools::with_run_scope(
            scope,
            crate::llm::relay_session::with_provider_session_key(
                format!("chat:{agent_id}"),
                Box::pin(run.run()),
            ),
        );
        let result = match &self.models {
            Some(models) => {
                let health = models.health.clone();
                health.run(&chosen.profile, answered, &destination).await
            }
            None => answered.await,
        };
        if cancel.is_superseded() {
            crate::llm::native::parked::cut_waiting_for_session_key(&format!("chat:{agent_id}"));
        } else {
            crate::llm::native::parked::close_waiting_for_session_key(&format!("chat:{agent_id}"));
        }
        if let Some(sink) = &checkpoint {
            // A call goes on between its turns, and a restart then has to find it.
            let in_call = overrides
                .voice
                .as_ref()
                .is_some_and(|voice| voice.connected());
            if cancel.is_shutdown() || in_call {
                sink.keep_for_resume();
            } else {
                let _ = sink.clear();
            }
        }
        let output = result?;
        Ok(TurnReport {
            text: output.text,
            output_tokens: output.output_tokens,
            limit: output.limit,
            undelivered: output.undelivered,
            transcript_rows: output.transcript_rows,
            used_tools: output.used_tools,
            chosen,
            agent_id,
            context_window: primary_window,
            last_request: output.last_request,
        })
    }
}
