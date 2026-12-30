//! Goal review model wiring: resolves the worker's profile and runs the reviewer loop with
//! read-only inspection tools plus a scoped codemode.
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use tokio::sync::RwLock;

use crate::app::models::ProfileHealth;
use crate::config::model_profiles::{ModelProfiles, current_model_profiles, model_ref_for};
use crate::llm::catalog::ProviderCatalog;
use crate::llm::fallback::{
    DEFAULT_RETRY_BACKOFF_MS, SAME_MODEL_RETRIES, can_retry_same_model, reasoning_effort,
    retry_backoff_ms,
};
use crate::llm::loop_runner::{
    TurnContext, TurnError, TurnEvent, TurnOutcome, run_turn_with_effort,
};
use crate::llm::messages::ChatMessage;
use crate::llm::providers::{ResolvedProvider, resolve};
use crate::llm::relay_session::with_provider_session_key;
use crate::llm::stream::Transport;
use crate::mcp::McpManager;
use crate::subagents::{
    CancelToken, FnReviewer, GOAL_REVIEW_MAX_STEPS, GoalModelCall, GoalModelRequest,
    GoalOnceResult, GoalReviewDeps, GoalReviewInput, GoalReviewer, GoalStep, GoalVerdict,
    LlmGoalReviewer, build_reviewer_system, filter_reviewer_tool_map,
};
use crate::tools::{Policy, Tool, ToolRegistry};

use super::EnvLookup;
use super::goal_review_tools::reviewer_codemode;
use super::tools::RegistrySlot;
use crate::tools::with_usage_origin;
use crate::usage::UsageOrigin;

fn resolve_provider(
    model: &str,
    catalog: &ProviderCatalog,
    env: &EnvLookup,
) -> Result<ResolvedProvider, String> {
    resolve(model, catalog, |name| env(name), None).map_err(|error| error.to_string())
}

struct SingleTurn<'a, T: Transport> {
    transport: &'a T,
    provider: &'a ResolvedProvider,
    registry: &'a ToolRegistry,
    policy: &'a Policy,
    system: &'a str,
    messages: Vec<ChatMessage>,
    effort: Option<&'a str>,
    cancel: &'a CancelToken,
}

async fn run_single_turn<T: Transport>(turn: SingleTurn<'_, T>) -> Result<TurnOutcome, TurnError> {
    let context = TurnContext {
        transport: turn.transport,
        provider: turn.provider,
        registry: Some(turn.registry),
        policy: turn.policy,
        approver: None,
        max_iterations: GOAL_REVIEW_MAX_STEPS,
        context_window: None,
        journal: None,
    };
    let mut on_event = |_: &TurnEvent| {};
    let run = with_usage_origin(
        UsageOrigin::System,
        run_turn_with_effort(
            context,
            Some(turn.system),
            turn.messages,
            turn.effort,
            &mut on_event,
        ),
    );
    tokio::select! {
        result = run => result,
        _ = turn.cancel.cancelled() => Err(TurnError {
            error: crate::llm::stream::StreamError::fatal(
                kou_protocol::TurnErrorCode::Unknown,
                turn.cancel.reason().unwrap_or_else(|| "aborted".to_owned()),
            ),
            messages: Vec::new(),
            usage: Default::default(),
            rounds: 0,
            profile_failure: false,
        }),
    }
}

struct ReviewerModels {
    primary: ResolvedProvider,
    fallback: Option<ResolvedProvider>,
    policy: Policy,
    primary_reasoning: Option<String>,
    fallback_reasoning: Option<String>,
}

async fn run_reviewer_turn<T: Transport + Clone + 'static>(
    transport: T,
    models: ReviewerModels,
    request: GoalModelRequest,
    cancel: CancelToken,
) -> Result<GoalOnceResult, String> {
    let mut messages = Vec::with_capacity(request.messages.len());
    for message in &request.messages {
        messages.push(
            serde_json::from_value::<ChatMessage>(message.clone())
                .map_err(|error| format!("invalid reviewer message: {error}"))?,
        );
    }
    let input_count = messages.len();
    let mut registry = ToolRegistry::new();
    for tool in request.tools.values() {
        registry
            .register(tool.clone())
            .map_err(|error| error.to_string())?;
    }
    let candidates = std::iter::once((&models.primary, models.primary_reasoning)).chain(
        models
            .fallback
            .as_ref()
            .map(|provider| (provider, models.fallback_reasoning)),
    );
    let mut outcome: Option<TurnOutcome> = None;
    let mut last_error = String::new();
    for (provider, reasoning) in candidates {
        let effort = reasoning.as_deref().and_then(reasoning_effort);
        for attempt in 1..=SAME_MODEL_RETRIES + 1 {
            let turn = SingleTurn {
                transport: &transport,
                provider,
                registry: &registry,
                policy: &models.policy,
                system: &request.system,
                messages: messages.clone(),
                effort,
                cancel: &cancel,
            };
            match run_single_turn(turn).await {
                Ok(result) => {
                    outcome = Some(result);
                    break;
                }
                Err(error) => {
                    if cancel.is_cancelled() {
                        return Err(cancel.reason().unwrap_or_else(|| "aborted".to_owned()));
                    }
                    let retryable = can_retry_same_model(&error.error);
                    last_error = error.error.message;
                    if attempt > SAME_MODEL_RETRIES || !retryable {
                        break;
                    }
                    let wait = retry_backoff_ms(attempt, DEFAULT_RETRY_BACKOFF_MS);
                    tokio::select! {
                        _ = tokio::time::sleep(std::time::Duration::from_millis(wait)) => {}
                        _ = cancel.cancelled() => {
                            return Err(cancel
                                .reason()
                                .unwrap_or_else(|| "aborted".to_owned()));
                        }
                    }
                }
            }
        }
        if outcome.is_some() {
            break;
        }
    }
    let Some(outcome) = outcome else {
        return Err(if last_error.is_empty() {
            "no model is configured for review".to_owned()
        } else {
            last_error
        });
    };
    let skip = if outcome
        .messages
        .first()
        .is_some_and(|message| matches!(message, ChatMessage::System { .. }))
    {
        input_count + 1
    } else {
        input_count
    };
    let mut step_messages = Vec::new();
    for message in outcome.messages.iter().skip(skip) {
        step_messages.push(serde_json::to_value(message).map_err(|error| error.to_string())?);
    }
    let steps = if step_messages.is_empty() {
        Vec::new()
    } else {
        vec![GoalStep {
            messages: step_messages,
        }]
    };
    Ok(GoalOnceResult {
        text: outcome.final_text,
        steps,
    })
}

pub struct GoalReviewerInputs<T: Transport> {
    pub transport: T,
    pub catalog: ProviderCatalog,
    pub cwd: PathBuf,
    pub model_profiles: ModelProfiles,
    pub default_profile: String,
    pub env: EnvLookup,
    pub policy: Policy,
    pub data_dir: PathBuf,
    pub slot: RegistrySlot,
    pub mcp: Option<Arc<RwLock<McpManager>>>,
    pub health: Option<Arc<ProfileHealth>>,
}

/// Builds the reviewer wired to the profile model and read-only inspection scope.
pub fn create_goal_reviewer<T: Transport + Clone + 'static>(
    inputs: GoalReviewerInputs<T>,
) -> Arc<dyn GoalReviewer> {
    let codemode = reviewer_codemode(
        inputs.slot.clone(),
        inputs.policy.clone(),
        inputs.data_dir.clone(),
        inputs.mcp.clone(),
    );
    let slot = inputs.slot;
    let tools_snapshot = Arc::new(move || {
        let Some(registry) = slot.read().ok().and_then(|guard| guard.clone()) else {
            return BTreeMap::new();
        };
        let mut all: BTreeMap<String, Arc<dyn Tool>> = BTreeMap::new();
        for name in registry.names() {
            if let Some(tool) = registry.get(&name) {
                all.insert(name, tool);
            }
        }
        filter_reviewer_tool_map(&all, Some(codemode.clone()))
    });
    Arc::new(FnReviewer(
        move |input: GoalReviewInput,
              cancel: CancelToken|
              -> BoxFuture<'static, Result<GoalVerdict, String>> {
            let transport = inputs.transport.clone();
            let catalog = inputs.catalog.clone();
            let cwd = inputs.cwd.clone();
            let model_profiles = inputs.model_profiles.clone();
            let default_profile = inputs.default_profile.clone();
            let env = inputs.env.clone();
            let policy = inputs.policy.clone();
            let health = inputs.health.clone();
            let tools_snapshot = tools_snapshot.clone();
            Box::pin(async move {
                let profile_id = input
                    .profile
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or(default_profile.as_str());
                let model_profiles = current_model_profiles(&cwd, &model_profiles);
                let profile_id = if model_profiles.contains_key(profile_id) {
                    profile_id
                } else {
                    default_profile.as_str()
                }
                .to_owned();
                let profile = model_profiles
                    .get(&profile_id)
                    .ok_or_else(|| format!("no model is configured for profile '{profile_id}'"))?;
                let primary_model = model_ref_for(&profile.primary);
                if primary_model.is_empty() {
                    return Err(format!("no model is configured for profile '{profile_id}'"));
                }
                let primary = resolve_provider(&primary_model, &catalog, &env)?;
                let fallback = match profile
                    .fallback
                    .as_ref()
                    .map(model_ref_for)
                    .filter(|model| !model.is_empty() && *model != primary_model)
                {
                    Some(model) => Some(resolve_provider(&model, &catalog, &env)?),
                    None => None,
                };
                let models = ReviewerModels {
                    primary,
                    fallback,
                    policy,
                    primary_reasoning: Some(profile.primary.reasoning.clone()),
                    fallback_reasoning: profile
                        .fallback
                        .as_ref()
                        .map(|target| target.reasoning.clone()),
                };
                let call_model: GoalModelCall = {
                    let transport = transport.clone();
                    Arc::new(move |request: GoalModelRequest| {
                        let transport = transport.clone();
                        let models = ReviewerModels {
                            primary: models.primary.clone(),
                            fallback: models.fallback.clone(),
                            policy: models.policy.clone(),
                            primary_reasoning: models.primary_reasoning.clone(),
                            fallback_reasoning: models.fallback_reasoning.clone(),
                        };
                        let cancel = request.cancel.clone();
                        Box::pin(async move {
                            run_reviewer_turn(transport, models, request, cancel).await
                        })
                    })
                };
                let deps = GoalReviewDeps::new(build_reviewer_system(), tools_snapshot, call_model);
                let reviewer = LlmGoalReviewer::new(deps);
                let key = format!("goal-review:{}", input.worker_session_id);
                let review = with_provider_session_key(key, reviewer.review(input, cancel));
                let Some(health) = health else {
                    return review.await;
                };
                let chat = crate::tools::current_run_scope()
                    .and_then(|scope| scope.chat_session_id)
                    .unwrap_or_default();
                health.run(&profile_id, review, &chat).await
            })
        },
    ))
}
