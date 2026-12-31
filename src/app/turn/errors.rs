//! Turn failures mapped to the stable error codes and actions clients already show.
use kou_protocol::{TurnErrorAction, TurnErrorCode};

use crate::gateway::push::turn_liveness::TurnInactivityError;
use crate::llm::fallback::turn_error_actions;
use crate::llm::stream::StreamError;

#[derive(Debug, Clone, PartialEq)]
pub struct TurnFailure {
    pub code: TurnErrorCode,
    pub message: String,
    pub retryable: bool,
    pub actions: Vec<TurnErrorAction>,
    pub profile_failure: bool,
    pub cancelled: bool,
    pub inactivity_ms: Option<i64>,
}

impl TurnFailure {
    pub fn new(
        code: TurnErrorCode,
        message: impl Into<String>,
        retryable: bool,
        profile_failure: bool,
    ) -> Self {
        TurnFailure {
            code,
            message: message.into(),
            retryable,
            actions: turn_error_actions(retryable),
            profile_failure,
            cancelled: false,
            inactivity_ms: None,
        }
    }

    pub fn from_stream(error: &StreamError, profile_failure: bool) -> Self {
        TurnFailure::new(
            error.code,
            error.message.clone(),
            error.retryable,
            profile_failure,
        )
    }

    pub fn from_text(message: impl Into<String>, profile_failure: bool) -> Self {
        TurnFailure::new(TurnErrorCode::Unknown, message, false, profile_failure)
    }

    pub fn no_model(profile: &str) -> Self {
        TurnFailure::new(
            TurnErrorCode::Model,
            format!("no model is configured for profile '{profile}'"),
            false,
            true,
        )
    }

    pub fn cancelled(reason: impl Into<String>) -> Self {
        let mut failure = TurnFailure::new(TurnErrorCode::Unknown, reason, false, false);
        failure.cancelled = true;
        failure
    }

    pub fn inactivity(error: &TurnInactivityError) -> Self {
        let mut failure = TurnFailure::new(TurnErrorCode::Timeout, error.to_string(), true, false);
        failure.inactivity_ms = Some(error.ms);
        failure
    }

    pub fn profiled(error: &StreamError) -> Self {
        TurnFailure::from_stream(error, true)
    }
}

impl std::fmt::Display for TurnFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for TurnFailure {}
