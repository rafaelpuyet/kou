//! Turn runner state, model resolution and completion review hook wiring.
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;

use kou_protocol::{
    ErrorEvent, PushEvent, TurnErrorAction, TurnErrorCode, TurnPhase, TurnState, TurnStatusEvent,
};

use crate::config::Config;
use crate::config::model_profiles::{DEFAULT_MODEL_PROFILE_ID, ModelProfiles, model_ref_for};
use crate::gateway::devices::now_ms;
use crate::gateway::turn::{TurnRequest, TurnRunner};
use crate::llm::catalog::ProviderCatalog;
use crate::llm::loop_runner::{TurnContext, resolve_max_iterations, run_turn};
use crate::llm::messages::{ChatMessage, to_chat_messages};
use crate::llm::providers::{ResolvedProvider, installation_catalog, resolve};
use crate::llm::stream::{HttpTransport, Transport};
use crate::session::TranscriptRole;
use crate::tools::base::base_tools;
use crate::tools::{Policy, PolicyOptions, ToolError, ToolRegistry, normalize_tool_rule};

use super::review::{CompletedTurn, ReviewHook, service_review_hook};
use super::runtime::full_runner_with_env;
use super::system;

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("no model is configured for profile '{0}'")]
    NoModel(String),
    #[error("{0}")]
    Provider(String),
    #[error("runtime setup failed: {0}")]
    System(String),
    #[error(transparent)]
    Tool(#[from] ToolError),
}

/// The policy an installation's config describes: per-tool rules plus command ask/deny lists,
/// and the access each connector declares in its manifest.
pub fn policy_from_config(config: &Config, data_dir: &Path) -> Policy {
    Policy::new(policy_rules(config)).with_data_dir(data_dir)
}

pub(crate) fn policy_rules(config: &Config) -> PolicyOptions {
    let mut tool_rules = std::collections::BTreeMap::new();
    for (name, raw) in &config.permissions.tools {
        if let Some(rule) = normalize_tool_rule(raw) {
            tool_rules.insert(name.clone(), rule);
        }
    }
    PolicyOptions {
        tool_rules,
        exec_ask: config.permissions.exec.ask.clone(),
        exec_deny: config.permissions.exec.deny.clone(),
    }
}

/// Reads the editable profile files as the system prompt, in the order they are meant to be read.
pub fn system_prompt(profile_dir: &Path) -> String {
    let mut sections = Vec::new();
    for name in ["SOUL.md", "USER.md", "MEMORY.md"] {
        let Ok(text) = std::fs::read_to_string(profile_dir.join(name)) else {
            continue;
        };
        let text = text.trim();
        if !text.is_empty() {
            sections.push(text.to_owned());
        }
    }
    sections.join("\n\n")
}

/// Reads one environment variable; injected so tests never touch the process environment.
pub type EnvLookup = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// A turn runtime over one transport: real HTTP in the binary, a scripted transport in tests.
pub struct LiveTurnRunner<T: Transport> {
    pub transport: T,
    pub catalog: ProviderCatalog,
    pub model_profiles: ModelProfiles,
    pub default_profile: String,
    pub registry: Arc<ToolRegistry>,
    pub policy: Policy,
    pub system: String,
    pub max_iterations: usize,
    pub env: EnvLookup,
    /// Called after every successful turn; never called when the turn fails.
    pub review_hook: Option<Arc<dyn ReviewHook>>,
}

impl LiveTurnRunner<HttpTransport> {
    /// Builds the runtime from the installation's config, with the base tools registered.
    pub fn from_config(config: &Config, cwd: &Path, data_dir: &Path) -> Result<Self, RuntimeError> {
        let mut registry = ToolRegistry::new();
        for tool in base_tools(data_dir.to_path_buf()) {
            registry.register(tool)?;
        }
        let memory_dir = system::memory_dir(config, data_dir);
        crate::tools::register_extra_tools(&mut registry, data_dir, &memory_dir)?;
        let env: EnvLookup = Arc::new(|name| std::env::var(name).ok());
        Ok(LiveTurnRunner {
            transport: HttpTransport::shared().counting_in(data_dir),
            catalog: installation_catalog(cwd),
            model_profiles: config.model_profiles.clone(),
            default_profile: DEFAULT_MODEL_PROFILE_ID.to_owned(),
            registry: Arc::new(registry),
            policy: policy_from_config(config, data_dir),
            system: system_prompt(&data_dir.join("profiles").join("default")),
            max_iterations: resolve_max_iterations(|name| std::env::var(name).ok()),
            env,
            review_hook: None,
        })
    }

    /// Builds the complete runtime: agent system prompt, full tool registry and review hook.
    pub fn from_config_full(
        config: &Config,
        cwd: &Path,
        data_dir: &Path,
    ) -> Result<Self, RuntimeError> {
        let env: EnvLookup = Arc::new(|name| std::env::var(name).ok());
        let transport = HttpTransport::shared().counting_in(data_dir);
        let catalog = installation_catalog(cwd);
        let review_hook = if crate::review::ReviewConfig::from_config(config).enabled {
            Some(service_review_hook(
                config,
                cwd,
                data_dir,
                transport.clone(),
                catalog,
                Arc::new(crate::app::models::ModelsSubsystem::with_cwd(
                    config, data_dir, cwd,
                )),
                env.clone(),
            ))
        } else {
            None
        };
        full_runner_with_env(config, cwd, data_dir, transport, env, review_hook)
    }
}

impl<T: Transport + Send + Sync> LiveTurnRunner<T> {
    /// The model reference a session uses: its assigned profile, else the default one.
    pub fn model_for_session(&self, profile: Option<&str>) -> Result<String, RuntimeError> {
        let id = profile
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .unwrap_or(&self.default_profile);
        let profile = self
            .model_profiles
            .get(id)
            .or_else(|| self.model_profiles.get(&self.default_profile))
            .ok_or_else(|| RuntimeError::NoModel(id.to_owned()))?;
        let model = model_ref_for(&profile.primary);
        if model.is_empty() {
            return Err(RuntimeError::NoModel(id.to_owned()));
        }
        Ok(model)
    }

    fn resolve_model(&self, profile: Option<&str>) -> Result<ResolvedProvider, RuntimeError> {
        let model = self.model_for_session(profile)?;
        let env = self.env.as_ref();
        resolve(&model, &self.catalog, |name| env(name), None)
            .map_err(|error| RuntimeError::Provider(error.to_string()))
    }

    async fn execute(&self, turn: TurnRequest) {
        let turn_id = next_turn_id();
        let _ = turn.emit(PushEvent::TurnStatus(TurnStatusEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(turn.session_id.clone()),
            turn_id: turn_id.clone(),
            state: TurnState::Running,
            phase: Some(TurnPhase::Thinking),
            detail: None,
            source_message: None,
            reason: None,
        }));

        let profile = turn
            .sessions
            .session(&turn.session_id)
            .ok()
            .flatten()
            .and_then(|session| session.model_profile);
        let provider = match self.resolve_model(profile.as_deref()) {
            Ok(provider) => provider,
            Err(error) => {
                self.fail(
                    &turn,
                    &turn_id,
                    TurnErrorCode::Model,
                    error.to_string(),
                    false,
                );
                return;
            }
        };

        let rows = match turn.sessions.load_transcript(&turn.session_id) {
            Ok(rows) => rows,
            Err(error) => {
                self.fail(
                    &turn,
                    &turn_id,
                    TurnErrorCode::Unknown,
                    error.to_string(),
                    true,
                );
                return;
            }
        };
        let input_count = rows.len();
        let turn_start = rows
            .iter()
            .rposition(|row| row.role == TranscriptRole::User && row.name.is_none())
            .unwrap_or(input_count);
        let messages = to_chat_messages(&rows, true);
        let system = (!self.system.trim().is_empty()).then_some(self.system.as_str());

        let context = TurnContext {
            transport: &self.transport,
            provider: &provider,
            registry: Some(self.registry.as_ref()),
            policy: &self.policy,
            approver: None,
            max_iterations: self.max_iterations,
            context_window: None,
            journal: None,
        };
        let outcome = run_turn(context, system, messages, &mut |_| {}).await;

        match outcome {
            Ok(outcome) => {
                // Persist the rows this turn added (assistant tool calls and tool results) with
                // their exact JSON so the next round replays them identically.
                let skip = input_count + usize::from(system.is_some());
                for message in outcome.messages.iter().skip(skip) {
                    if !matches!(
                        message,
                        ChatMessage::Assistant {
                            tool_calls: Some(_),
                            ..
                        } | ChatMessage::Tool { .. }
                            | ChatMessage::ToolResult { .. }
                    ) {
                        continue;
                    }
                    let row = crate::llm::messages::to_transcript_message(message);
                    let _ = turn.sessions.append_messages(&turn.session_id, &[row]);
                }
                let text = outcome.final_text.trim();
                if !text.is_empty() {
                    let _ = turn.append_assistant(text);
                    let _ = turn.emit_message(text);
                }
                let _ = turn.emit(PushEvent::TurnStatus(TurnStatusEvent {
                    id: 0,
                    at: now_ms(),
                    session_id: Some(turn.session_id.clone()),
                    turn_id,
                    state: TurnState::Done,
                    phase: Some(TurnPhase::Delivering),
                    detail: None,
                    source_message: None,
                    reason: None,
                }));
                if let Some(hook) = &self.review_hook {
                    let turn_rows = turn
                        .sessions
                        .load_transcript(&turn.session_id)
                        .ok()
                        .map(|all| {
                            if turn_start <= all.len() {
                                all[turn_start..].to_vec()
                            } else {
                                Vec::new()
                            }
                        })
                        .unwrap_or_default();
                    hook.after_turn(&CompletedTurn {
                        session_id: turn.session_id.clone(),
                        turn: turn_rows,
                        output_tokens: outcome.usage.output,
                    })
                    .await;
                }
            }
            Err(error) => {
                self.fail(
                    &turn,
                    &turn_id,
                    error.error.code,
                    error.error.message.clone(),
                    error.error.retryable,
                );
            }
        }
    }

    fn fail(
        &self,
        turn: &TurnRequest,
        turn_id: &str,
        code: TurnErrorCode,
        message: String,
        retryable: bool,
    ) {
        let actions = if retryable {
            vec![TurnErrorAction::Retry, TurnErrorAction::Model]
        } else {
            vec![TurnErrorAction::Model]
        };
        let _ = turn.emit(PushEvent::Error(ErrorEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(turn.session_id.clone()),
            code,
            message: message.clone(),
            retryable,
            profile_failure: None,
            actions,
            user_message_id: Some(turn.user_message_id),
        }));
        let _ = turn.emit(PushEvent::TurnStatus(TurnStatusEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(turn.session_id.clone()),
            turn_id: turn_id.to_owned(),
            state: TurnState::Failed,
            phase: None,
            detail: None,
            source_message: None,
            reason: Some(message),
        }));
    }
}

impl<T: Transport + Send + Sync> TurnRunner for LiveTurnRunner<T> {
    fn run<'a>(&'a self, turn: TurnRequest) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move { self.execute(turn).await })
    }
}

fn next_turn_id() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 8];
    rand::rng().fill(&mut bytes);
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("t{hex}")
}
