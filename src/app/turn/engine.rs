//! The turn runner: preflight, context assembly, attempt loop and final event delivery.
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use serde_json::Value;

use crate::config::Config;
use crate::config::model_profiles::ModelProfiles;
use crate::llm::catalog::ProviderCatalog;
use crate::llm::message_clean::to_chat_messages_with;
use crate::llm::messages::{ChatMessage, ToChatOptions};
use crate::llm::resume::SavedCall as ResumeCall;
use crate::llm::stream::Transport;
use crate::session::token_estimate::EstimableMessage;
use crate::session::{
    Summarizer, TranscriptMessage, TurnCheckpoint, TurnCheckpointStore,
    create_turn_checkpoint_store, estimate_messages_tokens, estimate_tokens, tail_start_by_tokens,
    token_tail_budget,
};
use crate::tools::{Approver, Policy, ToolRegistry};

use super::context::{ChosenModel, QuestionAsker, TurnObserver, TurnOptions, modelized_system};
use super::delivery::{TurnDelivery, default_delivery};

struct PromptConfig {
    config: Config,
    cwd: PathBuf,
    data_dir: PathBuf,
}

pub type ViewNotifier = Arc<
    dyn Fn(
            &crate::gateway::turn::TurnRequest,
            String,
            String,
            kou_protocol::ViewFormat,
        ) -> Result<i64, String>
        + Send
        + Sync,
>;

/// Result of one completed turn, also returned to callers that want its text and transcript.
#[derive(Debug, Clone)]
pub struct TurnReport {
    pub text: String,
    pub output_tokens: u64,
    pub limit: bool,
    pub undelivered: bool,
    pub transcript_rows: Vec<TranscriptMessage>,
    pub used_tools: Vec<String>,
    pub chosen: ChosenModel,
    pub agent_id: String,
    pub context_window: u64,
    pub last_request: Option<super::run_state::LastRequest>,
}

/// Optional resume state loaded from a durable checkpoint.
#[derive(Debug, Clone, Default)]
pub struct TurnResume {
    pub messages: Vec<ChatMessage>,
    pub calls: Vec<ResumeCall>,
    pub checkpoint: Option<TurnCheckpoint>,
}

impl TurnResume {
    pub fn from_checkpoint(checkpoint: &TurnCheckpoint) -> Option<Self> {
        let messages = checkpoint
            .messages
            .clone()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|value| {
                crate::llm::stored::stored_messages(&crate::llm::messages::rehydrate_media(&value))
            })
            .flatten()
            .collect();
        let calls = checkpoint
            .calls
            .iter()
            .map(|call| ResumeCall {
                id: call.id.clone(),
                name: call.name.clone(),
                input: call.input.clone(),
                result: call.result.clone(),
                error: call.error.clone(),
            })
            .collect();
        Some(TurnResume {
            messages,
            calls,
            checkpoint: Some(checkpoint.clone()),
        })
    }

    pub fn has_messages(&self) -> bool {
        self.checkpoint
            .as_ref()
            .is_some_and(|checkpoint| checkpoint.messages.is_some())
            || !self.messages.is_empty()
    }

    pub fn in_call(&self) -> bool {
        self.checkpoint
            .as_ref()
            .is_some_and(|checkpoint| checkpoint.in_call == Some(true))
    }

    pub fn delivery(&self) -> super::delivery::DeliveryState {
        let Some(flags) = self
            .checkpoint
            .as_ref()
            .and_then(|checkpoint| checkpoint.delivery.as_ref())
        else {
            return Default::default();
        };
        crate::app::turn::delivery::DeliveryState {
            used: flags.used,
            silent: flags.silent,
            attempted: flags.attempted == Some(true),
        }
    }
}

/// A complete turn runtime over one transport, usable wherever a `TurnRunner` is expected.
pub struct TurnEngine<T: Transport> {
    pub transport: T,
    pub catalog: ProviderCatalog,
    pub model_profiles: ModelProfiles,
    pub default_profile: String,
    pub registry: Arc<ToolRegistry>,
    pub policy: Policy,
    pub system: String,
    pub max_iterations: usize,
    pub env: crate::app::EnvLookup,
    pub review_hook: Option<Arc<dyn crate::app::ReviewHook>>,
    pub delivery: Arc<dyn TurnDelivery>,
    pub approver: Option<Arc<dyn Approver>>,
    pub questioner: Option<Arc<dyn QuestionAsker>>,
    pub observer: Option<Arc<dyn TurnObserver>>,
    pub checkpoints: Option<Arc<dyn TurnCheckpointStore + Send + Sync>>,
    pub summarizer: Option<Arc<dyn Summarizer>>,
    pub models: Option<Arc<crate::app::models::ModelsSubsystem>>,
    pub options: TurnOptions,
    pub data_dir: PathBuf,
    pub cwd: PathBuf,
    pub context_window: Option<Value>,
    pub live_settings: Option<Arc<crate::app::compose::live::RuntimeSettings>>,
    prompt_config: Option<PromptConfig>,
    live_model_profiles: RwLock<Option<ModelProfiles>>,
    live_registry: RwLock<Option<Arc<ToolRegistry>>>,
    reload_hook: RwLock<Option<Arc<dyn Fn() + Send + Sync>>>,
    pub view_notifier: Option<ViewNotifier>,
}

impl<T: Transport> TurnEngine<T> {
    pub fn from_runner(
        runner: crate::app::LiveTurnRunner<T>,
        data_dir: impl Into<PathBuf>,
    ) -> Self {
        let transport = runner.transport;
        let catalog = runner.catalog;
        let model_profiles = runner.model_profiles;
        let default_profile = runner.default_profile;
        let registry = runner.registry;
        let policy = runner.policy;
        let system = runner.system;
        let max_iterations = runner.max_iterations;
        let env = runner.env;
        let review_hook = runner.review_hook;
        let data_dir = data_dir.into();
        let options = TurnOptions::default().with_env(|name| (env)(name));
        let mut engine = TurnEngine {
            transport,
            catalog,
            model_profiles,
            default_profile,
            registry,
            policy,
            system,
            max_iterations,
            env,
            review_hook,
            delivery: default_delivery(),
            approver: None,
            questioner: None,
            observer: None,
            checkpoints: None,
            summarizer: None,
            models: None,
            options,
            cwd: std::env::current_dir().unwrap_or_default(),
            context_window: None,
            live_settings: None,
            data_dir: PathBuf::new(),
            prompt_config: None,
            live_model_profiles: RwLock::new(None),
            live_registry: RwLock::new(None),
            reload_hook: RwLock::new(None),
            view_notifier: None,
        };
        engine.use_data_dir(data_dir);
        engine
    }

    pub fn use_data_dir(&mut self, data_dir: PathBuf) {
        self.data_dir = data_dir;
        if !self.data_dir.as_os_str().is_empty() {
            crate::llm::native::access::load_client_settings(&self.data_dir);
            let store = Arc::new(create_turn_checkpoint_store(self.data_dir.clone()));
            self.checkpoints = Some(store as Arc<dyn TurnCheckpointStore + Send + Sync>);
        }
    }

    pub fn configure_prompt(
        mut self,
        config: &Config,
        cwd: impl Into<PathBuf>,
        data_dir: impl Into<PathBuf>,
    ) -> Self {
        let cwd = cwd.into();
        let data_dir = data_dir.into();
        self.context_window = config.context_window.map(Value::from);
        self.cwd = cwd.clone();
        self.use_data_dir(data_dir.clone());
        if self.models.is_none() && !data_dir.as_os_str().is_empty() {
            let models = Arc::new(crate::app::models::ModelsSubsystem::with_cwd(
                config, &data_dir, &cwd,
            ));
            models.load_stored();
            self.models = Some(models);
        }
        self.prompt_config = Some(PromptConfig {
            config: config.clone(),
            cwd,
            data_dir,
        });
        self
    }

    pub fn with_models(mut self, models: Arc<crate::app::models::ModelsSubsystem>) -> Self {
        self.models = Some(models);
        self
    }

    pub fn with_delivery(mut self, delivery: Arc<dyn TurnDelivery>) -> Self {
        self.delivery = delivery;
        self
    }

    pub fn with_approver(mut self, approver: Arc<dyn Approver>) -> Self {
        self.approver = Some(approver);
        self
    }

    pub fn with_questioner(mut self, questioner: Arc<dyn QuestionAsker>) -> Self {
        self.questioner = Some(questioner);
        self
    }

    pub fn with_observer(mut self, observer: Arc<dyn TurnObserver>) -> Self {
        self.observer = Some(observer);
        self
    }

    pub fn with_view_notifier(mut self, notifier: ViewNotifier) -> Self {
        self.view_notifier = Some(notifier);
        self
    }

    pub fn with_options(mut self, options: TurnOptions) -> Self {
        self.options = options;
        self
    }

    pub fn with_summarizer(mut self, summarizer: Arc<dyn Summarizer>) -> Self {
        self.summarizer = Some(summarizer);
        self
    }

    pub fn with_live_settings(
        mut self,
        settings: Arc<crate::app::compose::live::RuntimeSettings>,
    ) -> Self {
        self.live_settings = Some(settings);
        self
    }

    pub fn policy_snapshot(&self) -> Policy {
        self.policy.clone()
    }

    pub fn active_model_profiles(&self) -> ModelProfiles {
        if let Ok(guard) = self.live_model_profiles.read()
            && let Some(profiles) = guard.as_ref()
        {
            return profiles.clone();
        }
        self.model_profiles.clone()
    }

    pub fn active_registry(&self) -> Arc<ToolRegistry> {
        if let Ok(guard) = self.live_registry.read()
            && let Some(registry) = guard.as_ref()
        {
            return Arc::clone(registry);
        }
        Arc::clone(&self.registry)
    }

    pub fn set_registry(&self, registry: Arc<ToolRegistry>) {
        if let Ok(mut guard) = self.live_registry.write() {
            *guard = Some(registry);
        }
    }

    pub fn set_reload_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut guard) = self.reload_hook.write() {
            *guard = Some(hook);
        }
    }

    /// Reloads policy from `kou.config.json` and runs the composed tool refresh hook.
    pub fn reload_runtime(&self) {
        if let Some(prompt) = &self.prompt_config
            && let Ok(config) = crate::config::load_config(&prompt.cwd)
        {
            self.policy.update_rules(crate::app::policy_rules(&config));
            if let Ok(mut guard) = self.live_model_profiles.write() {
                *guard = Some(config.model_profiles.clone());
            }
        }
        let hook = self.reload_hook.read().ok().and_then(|guard| guard.clone());
        if let Some(hook) = hook {
            hook();
        }
    }

    pub(crate) fn compaction_threshold(&self) -> f64 {
        if let Some(settings) = &self.live_settings {
            let value = settings.compaction_threshold();
            if value > 0.0 && value <= 1.0 {
                return value;
            }
        }
        self.prompt_config
            .as_ref()
            .map(|prompt| prompt.config.compaction_threshold)
            .filter(|value| *value > 0.0 && *value <= 1.0)
            .unwrap_or(0.8)
    }

    pub(crate) fn system_for(
        &self,
        model: &str,
        session_id: &str,
        _context_window: u64,
        no_cache: bool,
    ) -> String {
        if let Some(prompt) = &self.prompt_config {
            let options = crate::app::PromptOptions {
                channel: self.options.system_channel.clone(),
                session: session_id.to_owned(),
                model: Some(model.to_owned()),
                skip_project: self.options.skip_project,
                skip_memory: self.options.skip_memory,
                fresh: no_cache,
                no_cache,
            };
            let names = self.active_registry().names();
            if let Ok(system) = crate::app::runtime_system_prompt(
                &prompt.config,
                &prompt.cwd,
                &prompt.data_dir,
                &names,
                &options,
            ) {
                return system;
            }
        }
        modelized_system(
            &self.system,
            model,
            session_id,
            &self.options.system_channel,
        )
    }

    pub(crate) fn history_for(
        &self,
        pending: &[TranscriptMessage],
        system: &str,
        summary: &str,
        window: u64,
        call: bool,
        capabilities: Option<&crate::llm::provider_main::ModelCapabilities>,
    ) -> Vec<ChatMessage> {
        let estimable: Vec<EstimableMessage> = pending.iter().map(EstimableMessage::from).collect();
        let tokens = estimate_messages_tokens(&estimable) as u64;
        let mut visible: Vec<TranscriptMessage> = pending.to_vec();
        if tokens > window {
            let reserved = estimate_tokens(system) + estimate_tokens(summary);
            let start = tail_start_by_tokens(pending, token_tail_budget(Some(window), reserved));
            visible = pending[start..].to_vec();
        }
        let messages = to_chat_messages_with(
            &visible,
            ToChatOptions {
                stamp: !call,
                clean: call,
            },
        );
        crate::llm::message_media::strip_unsupported_chat_media(&messages, capabilities)
    }
}
mod engine_build;
pub(crate) use engine_build::messages_to_values;
pub use engine_build::{config_full_engine, full_engine, full_engine_with_env};
