//! Mutable state of one running turn attempt.
use kou_protocol::TurnPhase;

use crate::llm::messages::{ChatMessage, ModelRequest};
use crate::session::TranscriptMessage;

use super::context::ChosenModel;
use super::continuation::ContinuationBudget;
use super::delivery::DeliveryState;
use super::errors::TurnFailure;

pub(crate) struct RunOutput {
    pub text: String,
    pub output_tokens: u64,
    pub limit: bool,
    pub undelivered: bool,
    pub transcript_rows: Vec<TranscriptMessage>,
    pub used_tools: Vec<String>,
    pub last_request: Option<LastRequest>,
}

/// The last request of a turn, kept so its summary can extend the prefix the provider cached.
#[derive(Debug, Clone)]
pub struct LastRequest {
    pub model: String,
    pub request: ModelRequest,
    pub context_window: u64,
    /// The run was summarized midway: its last request already condensed the history.
    pub compacted: bool,
    /// Rows of history it carried whole; none when part of them did not fit.
    pub history_rows: usize,
}

#[derive(Debug, Clone)]
pub(crate) struct RunState {
    pub chosen: ChosenModel,
    pub messages: Vec<ChatMessage>,
    pub active_model: String,
    pub active_system: String,
    pub context_window: u64,
    pub compacted: bool,
    pub turn_output_tokens: u64,
    pub used_tools: Vec<String>,
    pub attempt_used: Vec<String>,
    pub tool_failure: Option<TurnFailure>,
    pub delivery: DeliveryState,
    pub rounds: usize,
    pub max_rounds: usize,
    pub continuations: ContinuationBudget,
    pub start_length: usize,
    pub transcript_rows: Vec<TranscriptMessage>,
    pub last_phase: Option<(TurnPhase, Option<String>)>,
    pub retry_role: Option<&'static str>,
    pub user_media: Vec<crate::llm::messages::ContentPart>,
    pub media_limit: u64,
    pub last_request: Option<ModelRequest>,
}
