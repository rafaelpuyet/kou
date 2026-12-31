//! Turn configuration: model profile selection, context windows, options and cancellation.
use std::path::Path;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::Value;

use crate::config::model_profiles::{DEFAULT_REASONING, ModelProfiles, model_ref_for};
use crate::gateway::call::channel::VoiceChannel;
use crate::gateway::push::turn_liveness::resolve_turn_inactivity_ms;
use crate::llm::fallback::reasoning_effort;
use crate::llm::loop_bounds::{DEFAULT_TOOL_TIMEOUT_MS, resolve_loop_timeouts};
use crate::llm::messages::{ChatMessage, ModelRequest, ToolDefinition};
use crate::llm::provider_main::{ModelCapabilities, UNKNOWN_MODEL_CAPABILITIES};
use crate::llm::providers::ResolvedProvider;
use crate::session::{WindowOptions, resolve_context_window};

use super::continuation::{MAX_CONTINUATIONS, resolve_max_continuations};

#[derive(Debug, Clone)]
pub struct TurnOptions {
    pub subagent: bool,
    pub system_suffix: Option<String>,
    pub system_channel: String,
    pub skip_project: bool,
    pub skip_memory: bool,
    pub max_continuations: usize,
    pub backoff_ms: Option<u64>,
    pub same_model_retries: Option<usize>,
    pub inactivity_ms: i64,
    pub tool_timeout_ms: u64,
    /// Parity mode: an open turn without `send_message` is nudged to deliver before ending.
    pub require_send_message: bool,
}

impl Default for TurnOptions {
    fn default() -> Self {
        TurnOptions {
            subagent: false,
            system_suffix: None,
            system_channel: "push".to_owned(),
            skip_project: false,
            skip_memory: false,
            max_continuations: MAX_CONTINUATIONS,
            backoff_ms: None,
            same_model_retries: None,
            inactivity_ms: resolve_turn_inactivity_ms(),
            tool_timeout_ms: DEFAULT_TOOL_TIMEOUT_MS,
            require_send_message: false,
        }
    }
}

impl TurnOptions {
    pub fn with_env(mut self, env: impl Fn(&str) -> Option<String>) -> Self {
        self.max_continuations = resolve_max_continuations(&env);
        self.tool_timeout_ms = resolve_loop_timeouts(&env).tool_ms;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChosenModel {
    pub profile: String,
    pub profile_name: String,
    pub model: String,
    pub fallback: String,
    pub reasoning: String,
    pub fallback_reasoning: String,
    pub primary_context_window: Option<u64>,
    pub fallback_context_window: Option<u64>,
    pub model_error: Option<String>,
    pub capabilities: ModelCapabilities,
}

impl ChosenModel {
    pub fn window_for(&self, model: &str, context_window: Option<&Value>, cwd: &Path) -> u64 {
        let is_fallback =
            !self.fallback.is_empty() && model == self.fallback && model != self.model;
        if is_fallback {
            if let Some(window) = self.fallback_context_window {
                return window;
            }
        } else if let Some(window) = self.primary_context_window {
            return window;
        }
        let mut options = WindowOptions::new().model(model).cwd(cwd);
        if let Some(value) = context_window {
            options = options.context_window(value.clone());
        }
        resolve_context_window(&options)
    }

    pub fn reasoning_for(&self, is_fallback: bool) -> Option<&'static str> {
        let level = if is_fallback {
            &self.fallback_reasoning
        } else {
            &self.reasoning
        };
        reasoning_effort(level)
    }
}

pub fn select_model(
    profiles: &ModelProfiles,
    default_profile: &str,
    requested: Option<&str>,
) -> ChosenModel {
    let id = requested
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(default_profile);
    let Some(profile) = profiles.get(id).or_else(|| profiles.get(default_profile)) else {
        return missing(id);
    };
    let model = model_ref_for(&profile.primary);
    if model.is_empty() {
        return missing(id);
    }
    let (fallback, fallback_reasoning, fallback_window) = match &profile.fallback {
        Some(target) => {
            let reference = model_ref_for(target);
            if reference.is_empty() || reference == model {
                (String::new(), DEFAULT_REASONING.to_owned(), None)
            } else {
                (reference, target.reasoning.clone(), target.context_window)
            }
        }
        None => (String::new(), DEFAULT_REASONING.to_owned(), None),
    };
    ChosenModel {
        profile: id.to_owned(),
        profile_name: profile.name.clone(),
        model,
        fallback,
        reasoning: profile.primary.reasoning.clone(),
        fallback_reasoning,
        primary_context_window: profile.primary.context_window,
        fallback_context_window: fallback_window,
        model_error: None,
        capabilities: UNKNOWN_MODEL_CAPABILITIES,
    }
}

fn missing(id: &str) -> ChosenModel {
    ChosenModel {
        profile: id.to_owned(),
        profile_name: id.to_owned(),
        model: String::new(),
        fallback: String::new(),
        reasoning: DEFAULT_REASONING.to_owned(),
        fallback_reasoning: DEFAULT_REASONING.to_owned(),
        primary_context_window: None,
        fallback_context_window: None,
        model_error: Some(format!("no model is configured for profile '{id}'")),
        capabilities: UNKNOWN_MODEL_CAPABILITIES,
    }
}

/// Appends or replaces the model identity of a static system prompt.
pub fn modelized_system(base: &str, model: &str, session_id: &str, channel: &str) -> String {
    let line = format!("Model: {model}");
    let mut replaced = false;
    let mut lines: Vec<String> = base
        .lines()
        .map(|existing| {
            if !replaced && existing.trim_start().starts_with("Model: ") {
                replaced = true;
                line.clone()
            } else {
                existing.to_owned()
            }
        })
        .collect();
    if !replaced {
        if !base.trim().is_empty() && lines.is_empty() {
            lines.push(base.trim_end().to_owned());
        }
        let meta = [
            (!session_id.trim().is_empty()).then(|| format!("Session ID: {session_id}")),
            Some(line),
            (!channel.trim().is_empty()).then(|| format!("Platform: {channel}")),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("\n");
        if !meta.is_empty() {
            let mut text = lines.join("\n");
            if !text.trim().is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(&meta);
            return text;
        }
    }
    lines.join("\n")
}

pub fn join_system(parts: &[Option<&str>], base: &str) -> String {
    let mut sections = Vec::new();
    if !base.trim().is_empty() {
        sections.push(base.trim_end().to_owned());
    }
    for part in parts.iter().flatten() {
        let text = part.trim();
        if !text.is_empty() {
            sections.push(text.to_owned());
        }
    }
    sections.join("\n\n")
}

pub use crate::util::cancel::{TurnCancelKind, TurnCancellation};

/// Streaming hooks a caller can observe during a turn.
pub trait TurnObserver: Send + Sync {
    fn on_text_delta(&self, _delta: &str) {}
    fn on_reasoning(&self, _delta: &str) {}
    fn on_tool_call(&self, _name: &str) {}
    fn on_progress(&self, _tool: &str, _detail: &str) {}
    fn on_phase(&self, _phase: kou_protocol::TurnPhase, _detail: Option<&str>) {}
    fn on_activity(&self) {}

    fn usage(&self, _input: u64, _output: u64) {}
}

/// Per-turn overrides for the shared engine: an observer, a delivery target and call mode.
#[derive(Clone, Default)]
pub struct TurnOverrides {
    pub observer: Option<Arc<dyn TurnObserver>>,
    pub delivery: Option<Arc<dyn super::delivery::TurnDelivery>>,
    /// The reply is spoken: it reads without stamps or formatting.
    pub call: bool,
    pub voice: Option<Arc<VoiceChannel>>,
    /// A subagent run brings its own id, kept across restarts, and its session's profile.
    pub turn_id: Option<String>,
    pub profile: Option<String>,
}

/// Questions asked to the person during a turn, injected by the host runtime.
pub trait QuestionAsker: Send + Sync {
    fn ask<'a>(
        &'a self,
        turn: &'a crate::gateway::turn::TurnRequest,
        input: &'a Value,
    ) -> BoxFuture<'a, Result<String, String>>;
}

pub(crate) fn prompt_for(
    base_system: &str,
    summary: &str,
    history: Vec<ChatMessage>,
    user_text: &str,
    user_when: Option<String>,
    user_media: Option<Vec<crate::llm::messages::ContentPart>>,
) -> crate::agent::prompt::TurnPrompt {
    crate::agent::prompt::build_turn_prompt(crate::agent::prompt::TurnPromptInput {
        system: base_system.to_owned(),
        summary: summary.to_owned(),
        history,
        user_text: user_text.to_owned(),
        user_when,
        user_media,
    })
}

pub(crate) fn request_with_system(
    provider: &ResolvedProvider,
    system: &str,
    messages: &[ChatMessage],
    tools: &[ToolDefinition],
    effort: Option<&str>,
) -> ModelRequest {
    let mut full = Vec::with_capacity(messages.len() + 1);
    full.push(ChatMessage::system(system));
    full.extend_from_slice(messages);
    let mut request = ModelRequest::new(provider.model_id.clone(), full);
    if !tools.is_empty() {
        request.tools = Some(tools.to_vec());
    }
    request.reasoning_effort = effort.map(str::to_owned);
    request
}
