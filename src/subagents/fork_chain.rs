//! Subagent fork chain: resolves a model profile to its primary and fallback models, then runs
//! the fork through the shared retry and fallback chain.
use std::sync::Arc;

use futures_util::future::BoxFuture;

use crate::llm::fallback::{
    FallbackSignal, SAME_MODEL_RETRIES, backoff_base, can_retry_same_model, retry_backoff_ms,
    wait_backoff,
};
use crate::session::{ForkResult, TranscriptMessage};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkProvider {
    pub model: String,
}

impl ForkProvider {
    pub fn new(model: impl Into<String>) -> Self {
        ForkProvider {
            model: model.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ResolvedForkModel {
    pub model: String,
    pub fallback: String,
    pub context_window_override: Option<u64>,
    pub fallback_context_window_override: Option<u64>,
}

#[derive(Debug, Clone, Default)]
pub struct SubagentForkOptions {
    pub profile: Option<String>,
    pub abort_signal: Option<FallbackSignal>,
    pub context_window: Option<u64>,
    pub timeout_ms: Option<i64>,
    pub max_steps: Option<usize>,
    pub max_output_tokens: Option<u32>,
}

/// Options a fork call receives once its model and window are resolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkCallOptions {
    pub model: String,
    pub context_window: Option<u64>,
    pub timeout_ms: Option<i64>,
    pub max_steps: Option<usize>,
    pub max_output_tokens: Option<u32>,
}

pub type ForkRunFn = Arc<
    dyn Fn(
            Vec<TranscriptMessage>,
            ForkCallOptions,
        ) -> BoxFuture<'static, Result<ForkResult, String>>
        + Send
        + Sync,
>;

pub type DelegateTaskForkFn = Arc<
    dyn Fn(
            Vec<TranscriptMessage>,
            SubagentForkOptions,
        ) -> BoxFuture<'static, Result<ForkResult, String>>
        + Send
        + Sync,
>;

pub type ForkModelResolver = Arc<dyn Fn(Option<&str>) -> Option<ResolvedForkModel> + Send + Sync>;
pub type ForkEnv = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

#[derive(Clone)]
pub struct SubagentForkChainDeps {
    pub primary: Arc<dyn Fn() -> String + Send + Sync>,
    pub resolve_model: Option<ForkModelResolver>,
    pub create_provider_for: Arc<dyn Fn(&str) -> ForkProvider + Send + Sync>,
    pub run_fork: ForkRunFn,
    pub env: Option<ForkEnv>,
    pub backoff_ms: Option<u64>,
    pub same_model_retries: Option<usize>,
}

pub fn create_subagent_fork_fn(deps: SubagentForkChainDeps) -> DelegateTaskForkFn {
    let primary_fn = deps.primary;
    let resolve_model = deps.resolve_model;
    let create_provider_for = deps.create_provider_for;
    let run_fork = deps.run_fork;
    let env = deps.env;
    let backoff_ms = deps.backoff_ms;
    let same_model_retries = deps.same_model_retries;
    Arc::new(move |messages, opts| {
        let primary_fn = primary_fn.clone();
        let resolve_model = resolve_model.clone();
        let create_provider_for = create_provider_for.clone();
        let run_fork = run_fork.clone();
        let env = env.clone();
        Box::pin(async move {
            let resolved = resolve_model
                .as_ref()
                .and_then(|resolve| resolve(opts.profile.as_deref()));
            let primary = resolved
                .as_ref()
                .map(|model| model.model.clone())
                .unwrap_or_else(|| (primary_fn)())
                .trim()
                .to_owned();
            let fallback = resolved
                .as_ref()
                .map(|model| model.fallback.trim().to_owned())
                .filter(|fallback| !fallback.is_empty());
            let env_backoff = env.as_ref().and_then(|read| read("KOU_RETRY_BACKOFF_MS"));
            if primary.is_empty() {
                return Err("primary model is empty".to_owned());
            }
            let backoff = backoff_base(backoff_ms, |_| env_backoff.clone());
            let retries = same_model_retries.unwrap_or(SAME_MODEL_RETRIES);
            let use_fallback = fallback.as_ref().is_some_and(|fb| fb != &primary);
            let mut models = vec![(primary.clone(), false)];
            if use_fallback && let Some(fallback) = fallback.clone() {
                models.push((fallback, true));
            }
            let signal = opts.abort_signal.clone();
            let timeout_ms = opts.timeout_ms;
            let max_steps = opts.max_steps;
            let max_output_tokens = opts.max_output_tokens;
            let mut primary_error: Option<String> = None;
            let mut fallback_error: Option<String> = None;
            for (model, is_fallback) in &models {
                for attempt in 1..=retries + 1 {
                    let provider = (create_provider_for)(model);
                    let context_window = if *is_fallback {
                        resolved
                            .as_ref()
                            .and_then(|resolved| resolved.fallback_context_window_override)
                    } else {
                        resolved
                            .as_ref()
                            .and_then(|resolved| resolved.context_window_override)
                    };
                    let options = ForkCallOptions {
                        model: provider.model,
                        context_window,
                        timeout_ms,
                        max_steps,
                        max_output_tokens,
                    };
                    match run_fork(messages.clone(), options).await {
                        Ok(result) => return Ok(result),
                        Err(error) => {
                            if *is_fallback {
                                fallback_error = Some(error.clone());
                            } else {
                                primary_error = Some(error.clone());
                            }
                            if signal.as_ref().is_some_and(FallbackSignal::is_aborted)
                                || attempt > retries
                                || !can_retry_same_model(&error)
                            {
                                break;
                            }
                            let wait = retry_backoff_ms(attempt, backoff);
                            if !wait_backoff(wait, signal.as_ref()).await {
                                return Err(error);
                            }
                        }
                    }
                }
            }
            let primary_failed =
                primary_error.unwrap_or_else(|| "primary model is empty".to_owned());
            if use_fallback && let Some(fallback_error) = fallback_error {
                let fallback_model = fallback.unwrap_or_default();
                return Err(format!(
                    "primary model \"{}\" failed: {primary_failed}; fallback model \"{fallback_model}\" failed: {fallback_error}",
                    primary.clone()
                ));
            }
            Err(primary_failed)
        })
    })
}
