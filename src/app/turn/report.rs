//! Turn reporting: the durable status feed, liveness timer and failure classification.
use std::sync::Arc;

use kou_protocol::{TurnPhase, TurnState};

use crate::gateway::call::channel::{CallStep, VoiceChannel};
use crate::gateway::push::turn_liveness::{TurnInactivityError, TurnLiveness};
use crate::gateway::turn::TurnRequest;
use crate::llm::stream::Transport;
use crate::session::{TranscriptMessage, TranscriptRole};

use super::context::{TurnCancelKind, TurnCancellation, TurnOverrides};
use super::engine::{TurnEngine, TurnReport, TurnResume};
use super::errors::TurnFailure;
use super::{events, metrics};

impl<T: Transport> TurnEngine<T> {
    /// Runs one turn, reporting its status and failure events to the gateway feed.
    pub async fn run_turn(
        &self,
        turn: TurnRequest,
        cancel: TurnCancellation,
        resume: Option<TurnResume>,
    ) -> Result<TurnReport, TurnFailure> {
        self.run_turn_with(turn, cancel, resume, TurnOverrides::default())
            .await
    }

    /// Runs one turn with a per-turn observer, delivery target and call-mode semantics.
    pub async fn run_turn_with(
        &self,
        turn: TurnRequest,
        cancel: TurnCancellation,
        resume: Option<TurnResume>,
        overrides: TurnOverrides,
    ) -> Result<TurnReport, TurnFailure> {
        let mut scope = crate::tools::current_run_scope().unwrap_or_default();
        scope
            .session_id
            .get_or_insert_with(|| turn.session_id.clone());
        scope
            .chat_session_id
            .get_or_insert_with(|| turn.session_id.clone());
        crate::tools::with_run_scope(
            scope,
            Box::pin(self.run_reported(turn, cancel, resume, overrides)),
        )
        .await
    }

    /// Runs the turn and whatever is said in a call that joins it.
    async fn run_steps(
        &self,
        turn: &TurnRequest,
        turn_id: &str,
        cancel: &TurnCancellation,
        liveness: &Arc<TurnLiveness>,
        resume: Option<TurnResume>,
        overrides: &TurnOverrides,
    ) -> Result<TurnReport, TurnFailure> {
        if self.options.subagent {
            return self
                .run_inner(turn, turn_id, cancel, liveness, resume, overrides)
                .await;
        }
        let voice = turn
            .voice
            .clone()
            .unwrap_or_else(|| VoiceChannel::new("agent", None));
        let waiting = |on: bool| {
            if on {
                liveness.pause();
            } else {
                liveness.resume();
            }
        };
        let mut resume = resume;
        let result = voice
            .drive(
                &turn.text,
                cancel,
                &waiting,
                || TurnFailure::cancelled(cancel.reason()),
                |step| {
                    let resume = resume.take();
                    let overrides = TurnOverrides {
                        call: voice.live(),
                        voice: Some(Arc::clone(&voice)),
                        ..overrides.clone()
                    };
                    async move {
                        let turn = said_in_call(turn, &step)?;
                        self.run_inner(&turn, turn_id, &step.cancel, liveness, resume, &overrides)
                            .await
                    }
                },
            )
            .await;
        if voice.call_id().is_some()
            && !cancel.is_shutdown()
            && let Some(checkpoints) = &self.checkpoints
        {
            let _ = checkpoints.clear(&turn.session_id, Some(turn_id));
        }
        result
    }

    async fn run_reported(
        &self,
        turn: TurnRequest,
        cancel: TurnCancellation,
        resume: Option<TurnResume>,
        overrides: TurnOverrides,
    ) -> Result<TurnReport, TurnFailure> {
        let turn_id = resume
            .as_ref()
            .and_then(|resume| resume.checkpoint.as_ref())
            .map(|checkpoint| checkpoint.turn_id.clone())
            .or_else(|| overrides.turn_id.clone())
            .unwrap_or_else(next_turn_id);
        let publishes = !turn.internal();
        if publishes {
            let _ = events::turn_status(
                &turn,
                &turn_id,
                TurnState::Started,
                Some(TurnPhase::Thinking),
                None,
                turn.source_message(),
                None,
            );
        }
        let initial_rows = turn.sessions.load_transcript(&turn.session_id).ok();
        let turn_start = initial_rows.as_ref().map(|rows| {
            // A wake-up is not stored, so the turn begins with its answer.
            let stored = rows.last().is_some_and(|row| {
                row.role == TranscriptRole::User && row.content.trim() == turn.text.trim()
            });
            rows.len() - usize::from(stored)
        });
        let started_at = now_iso();
        let liveness = Arc::new(TurnLiveness::new(self.options.inactivity_ms));
        let timer = if self.options.inactivity_ms > 0 {
            let liveness_poll = liveness.clone();
            let cancel_poll = cancel.clone();
            let period =
                crate::gateway::push::turn_liveness::liveness_poll_ms(self.options.inactivity_ms)
                    .max(1) as u64;
            Some(tokio::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_millis(period)).await;
                    if let Some(error) = liveness_poll.poll() {
                        cancel_poll.cancel_inactivity(error.ms);
                        break;
                    }
                }
            }))
        } else {
            None
        };
        let result = self
            .run_steps(&turn, &turn_id, &cancel, &liveness, resume, &overrides)
            .await;
        liveness.stop();
        if let Some(timer) = timer {
            timer.abort();
        }
        let ended_at = now_iso();
        let records = (!turn.internal() || turn.opened_by_call())
            && !self.options.subagent
            && !self.data_dir.as_os_str().is_empty();
        let channel = if turn.opened_by_call() {
            "call"
        } else {
            "push"
        };
        match result {
            Ok(mut report) => {
                let failed = if report.limit {
                    Some("The turn reached its round limit.")
                } else if report.undelivered {
                    Some("The response could not be delivered.")
                } else {
                    None
                };
                if records {
                    let reason = match (report.limit, report.undelivered) {
                        (true, _) => "limit",
                        (_, true) => "failed",
                        _ => "delivered",
                    };
                    metrics::write_report(
                        &self.data_dir,
                        &turn_id,
                        (&started_at, &ended_at),
                        channel,
                        &report,
                        reason,
                    );
                }
                if let Some(reason) = failed {
                    if publishes {
                        let _ = events::turn_status(
                            &turn,
                            &turn_id,
                            TurnState::Failed,
                            None,
                            None,
                            None,
                            Some(reason.to_owned()),
                        );
                    }
                } else if publishes {
                    let _ = events::turn_status(
                        &turn,
                        &turn_id,
                        TurnState::Done,
                        None,
                        None,
                        None,
                        None,
                    );
                }
                if let Some(hook) = &self.review_hook {
                    let rows = turn
                        .sessions
                        .load_transcript(&turn.session_id)
                        .ok()
                        .map(|all| {
                            let start = turn_start.unwrap_or(0);
                            if start <= all.len() {
                                all[start..].to_vec()
                            } else {
                                Vec::new()
                            }
                        })
                        .unwrap_or(report.transcript_rows.clone());
                    hook.after_turn(&crate::app::CompletedTurn {
                        session_id: turn.session_id.clone(),
                        turn: rows,
                        output_tokens: report.output_tokens,
                    })
                    .await;
                }
                // A subagent hands over its result first; its runner summarizes afterwards.
                if failed.is_none() && !self.options.subagent {
                    tokio::select! {
                        _ = self.post_turn_compaction(&turn, &mut report) => {}
                        _ = conversation_gone(&cancel) => {}
                    }
                }
                Ok(report)
            }
            Err(failure) => {
                let failure = if cancel.kind() == Some(TurnCancelKind::Inactivity)
                    && let Some(ms) = cancel.inactivity_ms()
                {
                    TurnFailure::inactivity(&TurnInactivityError { ms })
                } else {
                    failure
                };
                let keep_for_resume = cancel.is_shutdown() && self.checkpoints.is_some();
                let interrupted = match cancel.kind() {
                    Some(TurnCancelKind::Inactivity) => false,
                    Some(_) => true,
                    None => failure.cancelled,
                };
                if !interrupted {
                    crate::util::logger::error(format!(
                        "[gateway] turn failed: {}",
                        failure_reason(&cancel, &failure)
                    ));
                }
                if records && !keep_for_resume {
                    let reason = if interrupted { "interrupted" } else { "failed" };
                    metrics::write_failure(
                        &self.data_dir,
                        &turn_id,
                        (&started_at, &ended_at),
                        channel,
                        reason,
                    );
                }
                if !keep_for_resume && publishes {
                    let reason = failure_reason(&cancel, &failure);
                    let _ = events::turn_status(
                        &turn,
                        &turn_id,
                        TurnState::Failed,
                        None,
                        None,
                        None,
                        Some(reason),
                    );
                }
                if !interrupted && publishes {
                    let _ = events::error(&turn, &turn_id, &failure);
                }
                Err(failure)
            }
        }
    }
}

/// The turn of one step of a call. What opened the turn is already in the chat's history; what the
/// call added to it is stored here.
fn said_in_call(turn: &TurnRequest, step: &CallStep) -> Result<TurnRequest, TurnFailure> {
    let added = &step.inputs[usize::from(step.first)..];
    let Some(last) = added.last() else {
        return Ok(turn.clone());
    };
    let rows: Vec<TranscriptMessage> = added
        .iter()
        .map(|input| {
            let mut row = TranscriptMessage::new(TranscriptRole::User, input.content.clone());
            row.name = Some(input.name.to_owned());
            row
        })
        .collect();
    turn.sessions
        .append_messages(&turn.session_id, &rows)
        .map_err(|error| TurnFailure::from_text(error.to_string(), false))?;
    Ok(TurnRequest {
        text: last.content.clone(),
        user_message_id: 0,
        ..turn.clone()
    })
}

/// A new message waits for the summary; a deleted conversation or a shutdown does not.
pub(super) async fn conversation_gone(cancel: &TurnCancellation) {
    cancel.cancelled().await;
    if !matches!(
        cancel.kind(),
        Some(TurnCancelKind::Deleted | TurnCancelKind::Shutdown)
    ) {
        std::future::pending::<()>().await;
    }
}

fn failure_reason(cancel: &TurnCancellation, failure: &TurnFailure) -> String {
    if let Some(ms) = failure.inactivity_ms {
        return format!(
            "No activity for {}",
            crate::gateway::push::turn_liveness::format_inactivity_ms(ms)
        );
    }
    match cancel.kind() {
        Some(TurnCancelKind::Superseded) => "interrupted".to_owned(),
        Some(TurnCancelKind::Shutdown) => "Turn interrupted by server shutdown".to_owned(),
        Some(TurnCancelKind::Deleted) => "The conversation was deleted".to_owned(),
        Some(TurnCancelKind::Inactivity) => {
            let ms = cancel.inactivity_ms().unwrap_or(0);
            format!(
                "No activity for {}",
                crate::gateway::push::turn_liveness::format_inactivity_ms(ms)
            )
        }
        _ => {
            let detail = crate::util::logger::redact(&failure.message);
            let trimmed = detail.trim();
            if trimmed.is_empty() {
                "Unknown turn error".to_owned()
            } else {
                trimmed.to_owned()
            }
        }
    }
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn next_turn_id() -> String {
    crate::subagents::sessions::random_uuid()
}
