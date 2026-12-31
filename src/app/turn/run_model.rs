//! Media-aware model calls: size fitting, retries, usage capture and capability learning.
use serde_json::Value;

use crate::app::models::ModelsSubsystem;
use crate::llm::media_learning::{MediaLearningStore, learn_from_failure, learn_from_success};
use crate::llm::message_media::chat_media_modalities;
use crate::llm::messages::{ChatMessage, ModelRequest};
use crate::llm::provider_main::ModelCapabilities;
use crate::llm::providers::ResolvedProvider;
use crate::llm::request_size::{fit_media, media_sizes, refused_for_size, retry_limit};
use crate::llm::stream::{StreamError, StreamEvent, StreamOutcome, Transport, stream_uncounted};
use crate::llm::usage::{
    UsageContext, UsageScope, capture_aborted, capture_stream_error, capture_stream_outcome,
};

use super::attempt::Run;
use super::errors::TurnFailure;

impl<'a, T: Transport> Run<'a, T> {
    fn usage_context(&self, provider: &ResolvedProvider) -> Option<(UsageContext, UsageScope)> {
        if self.engine.data_dir.as_os_str().is_empty() {
            return None;
        }
        let current = crate::tools::current_run_scope();
        let scope = UsageScope {
            forced: current.as_ref().and_then(|scope| scope.usage_origin),
            session_id: current.as_ref().and_then(|scope| scope.session_id.clone()),
            chat_session_id: current
                .as_ref()
                .and_then(|scope| scope.chat_session_id.clone())
                .or_else(|| Some(self.turn.session_id.clone())),
            routine_name: current
                .as_ref()
                .and_then(|scope| scope.routine_name.clone()),
            worker: current.as_ref().is_some_and(|scope| scope.worker)
                || self.engine.options.subagent,
        };
        Some((
            UsageContext {
                data_dir: self.engine.data_dir.clone(),
                provider: provider.name.clone(),
                model_id: provider.model_id.clone(),
            },
            scope,
        ))
    }

    fn messages_to_values(messages: &[ChatMessage]) -> Vec<Value> {
        messages
            .iter()
            .filter_map(|message| serde_json::to_value(message).ok())
            .collect()
    }

    fn fit_messages(&self, messages: &[ChatMessage], limit: u64) -> (Vec<ChatMessage>, bool) {
        let values = Self::messages_to_values(messages);
        if values.len() != messages.len() {
            return (messages.to_vec(), false);
        }
        let fitted = fit_media(&values, limit);
        if !fitted.changed {
            return (messages.to_vec(), false);
        }
        match fitted
            .messages
            .into_iter()
            .map(serde_json::from_value::<ChatMessage>)
            .collect::<Result<Vec<_>, _>>()
        {
            Ok(next) => (next, true),
            Err(_) => (messages.to_vec(), false),
        }
    }

    fn media_sizes(&self, messages: &[ChatMessage]) -> Vec<u64> {
        let values = Self::messages_to_values(messages);
        if values.len() != messages.len() {
            return Vec::new();
        }
        media_sizes(&values)
    }

    async fn send_request(
        &mut self,
        provider: &ResolvedProvider,
        request: &ModelRequest,
        on_event: &mut (dyn FnMut(StreamEvent) + Send),
    ) -> Result<Result<StreamOutcome, StreamError>, TurnFailure> {
        let liveness = self.liveness;
        let call = stream_uncounted(&self.engine.transport, provider, request, |event| {
            liveness.touch();
            on_event(event);
        });
        let result = self.wait_or_cancel(call).await;
        if let Some((usage_ctx, scope)) = self.usage_context(provider) {
            match &result {
                Ok(Ok(outcome)) => {
                    if !outcome.same_answer {
                        capture_stream_outcome(&usage_ctx, Some(&scope), outcome);
                    }
                }
                Ok(Err(error)) => {
                    capture_stream_error(&usage_ctx, Some(&scope), error);
                }
                Err(_) => {
                    capture_aborted(&usage_ctx, Some(&scope));
                }
            }
        }
        result
    }

    /// Sends one model call under the media size limit and records what the provider accepts.
    pub(crate) async fn model_call(
        &mut self,
        provider: &ResolvedProvider,
        request: &ModelRequest,
        max_tokens: Option<u32>,
        on_event: &mut (dyn FnMut(StreamEvent) + Send),
    ) -> Result<Result<StreamOutcome, StreamError>, TurnFailure> {
        let mut request = request.clone();
        if let Some(max_tokens) = max_tokens {
            request.max_tokens = Some(max_tokens);
        }
        let modalities = chat_media_modalities(&request.messages);
        let (fitted, _) = self.fit_messages(&request.messages, self.state.media_limit);
        request.messages = fitted;
        self.state.last_request = Some(request.clone());
        let mut result = self.send_request(provider, &request, on_event).await?;
        if let Err(error) = &result
            && refused_for_size(error)
        {
            let sizes = self.media_sizes(&request.messages);
            if let Some(limit) = retry_limit(&sizes) {
                let total: u64 = sizes.iter().sum();
                self.state.media_limit = limit;
                let (lighter, changed) = self.fit_messages(&request.messages, limit);
                if changed {
                    crate::log_warn!(
                        "[llm] request refused for its size with {total} bytes of media; sending it once more with up to {limit}"
                    );
                    request.messages = lighter;
                    result = self.send_request(provider, &request, on_event).await?;
                }
            }
        }
        if let Some(models) = &self.engine.models {
            let store = ModelsLearning(models.clone());
            let reference = format!("{}/{}", provider.name, provider.model_id);
            match &result {
                Ok(_) => learn_from_success(&store, &reference, &modalities),
                Err(error) => learn_from_failure(&store, &reference, error, &modalities),
            }
        }
        Ok(result)
    }
}

struct ModelsLearning(std::sync::Arc<ModelsSubsystem>);

impl MediaLearningStore for ModelsLearning {
    fn capabilities_for(&self, reference: &str) -> Option<ModelCapabilities> {
        Some(self.0.capabilities_for(reference))
    }

    fn learn(&self, reference: &str, patch: ModelCapabilities) {
        self.0.learn_capabilities(reference, &patch);
    }
}
