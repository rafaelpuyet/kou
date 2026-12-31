//! Turn run: primary/fallback chain, retry decisions and final delivery.
use crate::llm::fallback::{
    SAME_MODEL_RETRIES, TIMEOUT_RETRIES, backoff_base, can_retry_same_model, retry_backoff_ms,
};
use crate::llm::stream::StreamError;
use crate::session::{EstimableMessage, estimate_messages_tokens};
use kou_protocol::TurnPhase;

use super::attempt::{AttemptFailure, AttemptOutcome, Run, RunOutput};
use super::errors::TurnFailure;
use super::run_state::LastRequest;

impl<'a, T: crate::llm::stream::Transport> Run<'a, T> {
    fn last_request(&mut self) -> Option<LastRequest> {
        let request = self.state.last_request.take()?;
        let rows: Vec<_> = self.pending.iter().map(EstimableMessage::from).collect();
        let whole = estimate_messages_tokens(&rows) as u64 <= self.state.context_window;
        Some(LastRequest {
            model: self.state.active_model.clone(),
            request,
            context_window: self.state.context_window,
            compacted: self.state.compacted,
            history_rows: if whole { self.pending.len() } else { 0 },
        })
    }

    pub(crate) async fn run(mut self) -> Result<RunOutput, TurnFailure> {
        let chosen = self.state.chosen.clone();
        let models: Vec<(String, bool)> = if chosen.fallback.is_empty() {
            vec![(chosen.model.clone(), false)]
        } else {
            vec![
                (chosen.model.clone(), false),
                (chosen.fallback.clone(), true),
            ]
        };
        let backoff = backoff_base(self.engine.options.backoff_ms, |name| {
            (self.engine.env)(name)
        });
        let retries = self
            .engine
            .options
            .same_model_retries
            .unwrap_or(SAME_MODEL_RETRIES);
        let mut primary_error: Option<StreamError> = None;
        let mut fallback_error: Option<StreamError> = None;
        let mut outcome: Option<AttemptOutcome> = None;
        'models: for (model, is_fallback) in &models {
            let mut timeouts = 0usize;
            for attempt in 1..=retries + 1 {
                if self.cancel.is_cancelled() {
                    return Err(TurnFailure::cancelled(self.cancel.reason()));
                }
                self.state.attempt_used.clear();
                let is_retry = attempt > 1 || *is_fallback;
                match self.run_attempt(model, *is_fallback, is_retry).await {
                    Ok(completed) => {
                        if *is_fallback {
                            crate::log_info!("[llm] fallback: responded \"{model}\"");
                        }
                        outcome = Some(completed);
                        break 'models;
                    }
                    Err(AttemptFailure::Cancelled(failure))
                    | Err(AttemptFailure::Fatal(failure)) => return Err(failure),
                    Err(AttemptFailure::Provider(error)) => {
                        crate::log_warn!(
                            "[llm] \"{model}\" failed on attempt {attempt}: {}",
                            error.message
                        );
                        if *is_fallback {
                            fallback_error = Some(error.clone());
                        } else {
                            primary_error = Some(error.clone());
                        }
                        if attempt > retries {
                            break;
                        }
                        if error.code == kou_protocol::TurnErrorCode::Timeout {
                            timeouts += 1;
                            if timeouts > TIMEOUT_RETRIES {
                                break;
                            }
                        }
                        if !can_retry_same_model(&error) || self.out_of_rounds() {
                            break;
                        }
                        if let Some(observer) = self.observer {
                            observer.on_activity();
                        }
                        let role = if *is_fallback { "fallback" } else { "primary" };
                        self.emit_phase(TurnPhase::Retrying, Some(role));
                        let wait = retry_backoff_ms(attempt, backoff);
                        self.wait_retry(wait).await?;
                    }
                }
            }
        }
        let Some(outcome) = outcome else {
            let failure = match (primary_error, fallback_error) {
                (Some(primary), Some(fallback)) => {
                    let combined = StreamError {
                        code: fallback.code,
                        message: format!(
                            "primary model \"{}\" failed: {}; fallback model \"{}\" failed: {}",
                            chosen.model, primary.message, chosen.fallback, fallback.message
                        ),
                        retryable: fallback.retryable,
                        status: fallback.status,
                    };
                    TurnFailure::profiled(&combined)
                }
                (_, Some(fallback)) => TurnFailure::profiled(&fallback),
                (Some(primary), None) => TurnFailure::profiled(&primary),
                (None, None) => TurnFailure::from_text("turn failed", true),
            };
            return Err(failure);
        };
        if let Some(failure) = self.state.tool_failure.clone()
            && !self.state.delivery.used
            && !outcome.limit
        {
            return Err(failure);
        }
        if self.state.used_tools.is_empty() {
            crate::log_info!("[tools] none");
        } else {
            crate::log_info!("[tools] used: {}", self.state.used_tools.join(", "));
        }
        let final_text = if !self.engine.options.subagent && outcome.text.trim().is_empty() {
            "(no text from model)".to_owned()
        } else {
            outcome.text.clone()
        };
        let limit = outcome.limit
            || (!self.state.delivery.attempted
                && !self.state.delivery.closed()
                && self.state.continuations.used >= self.state.continuations.max);
        Ok(RunOutput {
            text: final_text,
            output_tokens: self.state.turn_output_tokens,
            limit,
            undelivered: self.state.delivery.attempted && !self.state.delivery.closed(),
            transcript_rows: self.state.transcript_rows.clone(),
            used_tools: self.state.used_tools.clone(),
            last_request: self.last_request(),
        })
    }
}
