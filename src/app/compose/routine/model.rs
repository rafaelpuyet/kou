//! The model stage of a routine: the profile's models with retries, over a resumable log.
use crate::app::turn::{ChosenModel, select_model};
use crate::llm::fallback::{DEFAULT_RETRY_BACKOFF_MS, reasoning_effort, retry_backoff_ms};
use crate::llm::loop_runner::{RunJournal, TurnContext, TurnOutcome, run_turn_with_effort};
use crate::llm::messages::ChatMessage;
use crate::llm::providers::{ResolvedProvider, resolve};
use crate::llm::stream::Transport;
use crate::routine::{RoutineJob, effective_routine_profile};
use crate::tools::registry::ToolRegistry;

use super::agent::RoutineAgent;

const ATTEMPTS: usize = 3;

/// The models a run uses right now; a retry minutes later follows the profile's changes.
pub(super) struct Route {
    pub(super) chosen: ChosenModel,
    primary: ResolvedProvider,
    fallback: Option<ResolvedProvider>,
}

pub(super) struct Answer {
    pub(super) outcome: TurnOutcome,
    pub(super) used_fallback: bool,
}

pub(super) struct ModelStage<'a> {
    pub(super) registry: &'a ToolRegistry,
    pub(super) journal: &'a dyn RunJournal,
    pub(super) system: &'a str,
    pub(super) max_iterations: usize,
    pub(super) prefer_fallback: bool,
}

impl<T: Transport + Clone + 'static> RoutineAgent<T> {
    pub(super) fn route(&self, job: &RoutineJob) -> Result<Route, String> {
        self.route_for(effective_routine_profile(&self.data_dir, job).as_deref())
    }

    pub(super) fn route_for(&self, profile: Option<&str>) -> Result<Route, String> {
        let chosen = select_model(&self.current_profiles(), &self.default_profile, profile);
        if let Some(error) = chosen.model_error {
            return Err(error);
        }
        let env = self.env.as_ref();
        let primary = resolve(&chosen.model, &self.catalog, |name| env(name), None)
            .map_err(|error| error.to_string())?;
        let fallback = (!chosen.fallback.is_empty() && chosen.fallback != chosen.model)
            .then(|| resolve(&chosen.fallback, &self.catalog, |name| env(name), None).ok())
            .flatten();
        Ok(Route {
            chosen,
            primary,
            fallback,
        })
    }

    pub(super) async fn answer(
        &self,
        route: &Route,
        stage: &ModelStage<'_>,
        messages: &(dyn Fn() -> Vec<ChatMessage> + Sync),
    ) -> Result<Answer, String> {
        let chosen = &route.chosen;
        let primary = (
            &route.primary,
            &chosen.reasoning,
            chosen.primary_context_window,
            false,
        );
        let fallback = route.fallback.as_ref().map(|provider| {
            (
                provider,
                &chosen.fallback_reasoning,
                chosen.fallback_context_window,
                true,
            )
        });
        let entries: Vec<_> = match fallback {
            Some(fallback) if stage.prefer_fallback => vec![fallback],
            Some(fallback) => vec![primary, fallback],
            None => vec![primary],
        };
        let mut last = "the routine model call failed".to_owned();
        for (provider, reasoning, context_window, used_fallback) in entries {
            for attempt in 1..=ATTEMPTS {
                let context = TurnContext {
                    transport: &self.transport,
                    provider,
                    registry: Some(stage.registry),
                    policy: &self.policy,
                    approver: self.approver.as_deref(),
                    max_iterations: stage.max_iterations,
                    context_window,
                    journal: Some(stage.journal),
                };
                let effort = reasoning_effort(reasoning);
                let result = run_turn_with_effort(
                    context,
                    Some(stage.system),
                    messages(),
                    effort,
                    &mut |_| {},
                )
                .await;
                let error = match result {
                    Ok(outcome) => {
                        return Ok(Answer {
                            outcome,
                            used_fallback,
                        });
                    }
                    Err(error) => error.error,
                };
                last = error.message;
                if !error.retryable || attempt == ATTEMPTS {
                    break;
                }
                let wait = retry_backoff_ms(attempt, DEFAULT_RETRY_BACKOFF_MS);
                tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
            }
        }
        Err(last)
    }
}
