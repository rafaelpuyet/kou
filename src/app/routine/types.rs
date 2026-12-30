//! Model choice shape used by routine and review runs.
use crate::app::models::ModelCapabilities;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RoutineModelChoice {
    pub model: String,
    pub fallback: String,
    pub model_error: Option<String>,
    pub capabilities: Option<ModelCapabilities>,
    pub profile: Option<String>,
    pub reasoning: Option<String>,
    pub fallback_reasoning: Option<String>,
    pub context_window_override: Option<u64>,
    pub fallback_context_window_override: Option<u64>,
}

impl RoutineModelChoice {
    pub fn with_error(message: impl Into<String>) -> Self {
        RoutineModelChoice {
            model_error: Some(message.into()),
            ..RoutineModelChoice::default()
        }
    }
}
