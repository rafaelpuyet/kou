//! Model-backed session compaction summarizer wired to the runtime transport and models.
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::Value;

use crate::config::model_profiles::ModelProfiles;
use crate::llm::catalog::ProviderCatalog;
use crate::llm::fallback::{
    SAME_MODEL_RETRIES, backoff_base, can_retry_same_model, reasoning_effort, retry_backoff_ms,
};
use crate::llm::messages::{ChatMessage, ModelRequest};
use crate::llm::providers::resolve;
use crate::llm::stream::{StreamOutcome, Transport, stream_chat};
use crate::session::{
    Summarizer, SummaryContext, SummaryReplay, TranscriptMessage, build_checkpoint_instruction,
    build_compaction_instruction, estimate_model_tokens, estimate_tokens, estimate_tools_tokens,
    is_truncated_summary, to_model_messages,
};
use crate::tools::with_usage_origin;
use crate::usage::UsageOrigin;

use super::EnvLookup;
use super::turn::select_model;

/// Summarizes with the conversation's own model, over its last request when there is one.
pub struct ModelSummarizer<T: Transport> {
    pub transport: T,
    pub catalog: ProviderCatalog,
    pub model_profiles: ModelProfiles,
    pub default_profile: String,
    pub env: EnvLookup,
}

impl<T: Transport + Clone + 'static> ModelSummarizer<T> {
    pub fn new(
        transport: T,
        catalog: ProviderCatalog,
        model_profiles: ModelProfiles,
        default_profile: impl Into<String>,
        env: EnvLookup,
    ) -> Self {
        ModelSummarizer {
            transport,
            catalog,
            model_profiles,
            default_profile: default_profile.into(),
            env,
        }
    }
}

async fn summarize_window<T: Transport>(
    summarizer: &ModelSummarizer<T>,
    window: Vec<TranscriptMessage>,
    previous_summary: String,
    context: SummaryContext,
) -> Result<String, String> {
    let chosen = select_model(
        &summarizer.model_profiles,
        &summarizer.default_profile,
        None,
    );
    let (model, fallback) = if context.model.is_empty() {
        if let Some(error) = chosen.model_error {
            return Err(error);
        }
        (chosen.model, String::new())
    } else {
        (context.model, context.fallback)
    };
    let replay = context.replay.and_then(replay_request);
    let mut candidates = vec![model.clone()];
    if !fallback.is_empty() && fallback != model {
        candidates.push(fallback);
    }
    let mut last_error = String::new();
    for (index, model) in candidates.iter().enumerate() {
        let env = summarizer.env.as_ref();
        let provider = match resolve(model, &summarizer.catalog, |name| env(name), None) {
            Ok(provider) => provider,
            Err(error) => {
                last_error = error.to_string();
                continue;
            }
        };
        let mut request = replay
            .clone()
            .unwrap_or_else(|| window_request(&window, &previous_summary));
        request.model = provider.model_id.clone();
        if index > 0 {
            request.reasoning_effort =
                reasoning_effort(&chosen.fallback_reasoning).map(str::to_owned);
        }
        for attempt in 1..=SAME_MODEL_RETRIES + 1 {
            match stream_chat(&summarizer.transport, &provider, &request, |_| {}).await {
                Ok(outcome) => return usable_summary(outcome),
                Err(error) => {
                    let retry = attempt <= SAME_MODEL_RETRIES && can_retry_same_model(&error);
                    last_error = error.message;
                    if !retry {
                        break;
                    }
                    let backoff = backoff_base(None, |name| env(name));
                    let wait = retry_backoff_ms(attempt, backoff);
                    tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
                }
            }
        }
    }
    Err(last_error)
}

fn usable_summary(outcome: StreamOutcome) -> Result<String, String> {
    if let Some(reason) = outcome.finish_reason.as_deref()
        && is_truncated_summary(reason)
    {
        return Err(format!("summarizer output unusable ({reason})"));
    }
    if outcome.text.trim().is_empty() {
        return Err("empty summarizer output".to_owned());
    }
    Ok(outcome.text)
}

/// The conversation as it was last sent plus the instruction, or nothing when it does not fit.
fn replay_request(replay: SummaryReplay) -> Option<ModelRequest> {
    if replay.span_length == 0 {
        return None;
    }
    let mut request = replay.request;
    let instruction = build_checkpoint_instruction(replay.span_length);
    let messages: Vec<Value> = request
        .messages
        .iter()
        .filter_map(|message| serde_json::to_value(message).ok())
        .collect();
    let tools = request
        .tools
        .as_ref()
        .and_then(|tools| serde_json::to_value(tools).ok());
    let tokens = estimate_model_tokens(&messages)
        + estimate_tools_tokens(tools.as_ref())
        + estimate_tokens(&instruction);
    if tokens as u64 >= replay.context_window {
        return None;
    }
    request.messages.push(ChatMessage::user(instruction));
    request.tool_choice = request.tools.is_some().then(|| "none".to_owned());
    request.max_tokens = None;
    Some(request)
}

fn window_request(window: &[TranscriptMessage], previous_summary: &str) -> ModelRequest {
    let (rows, system) = to_model_messages(window);
    let mut messages: Vec<ChatMessage> = Vec::with_capacity(rows.len() + 2);
    if !system.trim().is_empty() {
        messages.push(ChatMessage::system(system));
    }
    messages.extend(
        rows.into_iter()
            .filter_map(|row| serde_json::from_value(row).ok()),
    );
    messages.push(ChatMessage::user(build_compaction_instruction(
        previous_summary,
    )));
    ModelRequest::new(String::new(), messages)
}

impl<T: Transport + Clone + 'static> Summarizer for ModelSummarizer<T> {
    fn summarize(
        &self,
        window: Vec<TranscriptMessage>,
        previous_summary: String,
        context: SummaryContext,
    ) -> BoxFuture<'static, Result<String, String>> {
        let transport = self.transport.clone();
        let catalog = self.catalog.clone();
        let model_profiles = self.model_profiles.clone();
        let default_profile = self.default_profile.clone();
        let env = self.env.clone();
        Box::pin(async move {
            let summarizer = ModelSummarizer {
                transport,
                catalog,
                model_profiles,
                default_profile,
                env,
            };
            with_usage_origin(
                UsageOrigin::System,
                summarize_window(&summarizer, window, previous_summary, context),
            )
            .await
        })
    }
}

/// Convenience constructor for compose and tests.
pub fn model_summarizer<T: Transport + Clone + 'static>(
    transport: T,
    catalog: ProviderCatalog,
    model_profiles: ModelProfiles,
    default_profile: impl Into<String>,
    env: EnvLookup,
) -> Arc<dyn Summarizer> {
    Arc::new(ModelSummarizer::new(
        transport,
        catalog,
        model_profiles,
        default_profile,
        env,
    ))
}
