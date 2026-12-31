//! A model round whose rejected media is replaced with notes and retried.
use crate::llm::message_media::{chat_media_modalities, replace_unsupported_chat_media};
use crate::llm::messages::ToolDefinition;
use crate::llm::model_media::{
    CapabilityField, MediaModality, capability_field, unsupported_modalities,
};
use crate::llm::providers::ResolvedProvider;
use crate::llm::stream::{StreamOutcome, Transport};

use super::attempt::{AttemptFailure, Run};
use super::context::request_with_system;
use super::engine::messages_to_values;

fn set_rejected(
    capabilities: &mut crate::llm::provider_main::ModelCapabilities,
    modality: MediaModality,
) {
    match capability_field(modality) {
        CapabilityField::Vision => capabilities.vision = Some(false),
        CapabilityField::Audio => capabilities.audio = Some(false),
        CapabilityField::Video => capabilities.video = Some(false),
        CapabilityField::Documents => capabilities.documents = Some(false),
    }
}

impl<'a, T: Transport> Run<'a, T> {
    pub(crate) async fn stream_round_with_media(
        &mut self,
        provider: &ResolvedProvider,
        model: &str,
        run_system: &str,
        reasoning: Option<&str>,
        tools: &[ToolDefinition],
    ) -> Result<StreamOutcome, AttemptFailure> {
        let mut media_rounds = 0usize;
        loop {
            let request =
                request_with_system(provider, run_system, &self.state.messages, tools, reasoning);
            let attempt = match self.stream_step(provider, &request, None).await {
                Ok(attempt) => attempt,
                Err(failure) => return Err(AttemptFailure::Cancelled(failure)),
            };
            match attempt {
                Ok(outcome) => return Ok(outcome),
                Err(error) => {
                    if media_rounds < 3 {
                        let present = chat_media_modalities(&self.state.messages);
                        if let Some(rejected) = unsupported_modalities(&error, &present)
                            && !rejected.is_empty()
                        {
                            let (rewritten, changed) =
                                replace_unsupported_chat_media(&self.state.messages, &rejected);
                            if changed {
                                self.state.messages = rewritten;
                                for modality in &rejected {
                                    set_rejected(&mut self.state.chosen.capabilities, *modality);
                                }
                                media_rounds += 1;
                                let listed = rejected
                                    .iter()
                                    .map(|modality| modality.as_str())
                                    .collect::<Vec<_>>()
                                    .join(", ");
                                crate::log_warn!(
                                    "[llm] \"{model}\" rejected {listed} input; retrying with a note instead of the media"
                                );
                                if let Some(checkpoint) = self.checkpoint {
                                    let _ = checkpoint
                                        .model_call(messages_to_values(&self.state.messages));
                                }
                                continue;
                            }
                        }
                    }
                    return Err(AttemptFailure::Provider(error));
                }
            }
        }
    }
}
