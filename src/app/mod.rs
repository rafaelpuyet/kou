//! The running agent: connects the gateway's turn boundary to the model provider, the shared
//! tool registry and the permission policy the installation is configured with.
pub mod app_curator;
pub mod app_designer;
pub mod app_journal;
pub mod app_mcp;
pub mod app_memory;
pub mod app_state;
pub mod app_update;
pub mod app_voice;
pub mod bootstrap;
pub mod call;
mod classifiers;
pub mod compose;
pub mod config;
pub mod goal_review;
mod goal_review_tools;
pub mod lifecycle;
pub mod lock;
pub mod models;
pub mod review;
pub mod routine;
mod runner;
mod runtime;
mod script_host;
pub mod settings;
mod subagent_worker;
mod system;
pub mod todo_review;
pub mod tools;
pub mod turn;

pub use app_curator::{
    CuratorConfig, CuratorWiring, curator_config, run_curator_once, start_curator,
};
pub use app_designer::{
    ApprovalDesignerAdapter, ModelDesigner, WidgetDesignerAdapter, model_designer,
};
pub use app_journal::{ModelSummarizer, model_summarizer};
pub use app_mcp::{ConnectAllFn, McpReloadWatch, McpWiring};
pub use app_memory::{
    effective_embeddings, effective_reranker, local_embedding_model, local_memory_models,
    local_reranker_model, memory_settings_snapshot,
};
pub use app_state::{AppState, create_app_state};
pub use app_update::{UpdateWiring, create_update_wiring};
pub use app_voice::{spoken_language_prefix, stt_runtime_provider, voice_runtime_settings};
pub use bootstrap::{
    AppBase, MemoryLimitConfig, bootstrap_app, bootstrap_app_in, bootstrap_app_with,
};
pub use call::{
    AgentCallResponder, ConfiguredCallSpeaker, ConfiguredCallTranscriber, persist_call_summary,
};
pub use compose::gateway::GatewayBinding;
pub use compose::live::{RuntimeSettings, SettingsWatch, live_compaction_threshold};
pub use compose::recovery::AppRecoveryExecutor;
pub use compose::{ComposeOptions, ComposedRuntime, compose_http, compose_with_transport};
pub use config::{
    CHAT_SESSION_ID, EPHEMERAL_SESSION_ID, NO_MODEL_CONFIGURED, api_key_status,
    read_raw_config_sync, safe_lane,
};
pub use lifecycle::{
    GatewayStop, RoutineStop, StopDeps, StopHandler, SubagentStop, ToolsStop, create_stop_handler,
};
pub use lock::{InstanceLock, LOCK_FILE, LOCKED_MESSAGE, acquire_instance_lock};
pub use models::{
    CapabilitySource, ModelsSubsystem, ProfileHealth, ResolvedRunModel, add_custom_model,
    custom_models, forget_custom_models, forget_provider_capabilities, is_provider_failure,
    link_companion, load_context_windows, load_model_capabilities, remove_custom_model,
    restore_accounts, save_context_window, save_model_capabilities,
};
pub use review::{
    CompletedTurn, NoopReviewHook, ReviewHook, ServiceReviewHook, service_review_hook,
};
pub use routine::{
    RoutineAgendaItem, RoutineAgentRunner, RoutineModelChoice, RoutinePromptDeps, RoutineRefs,
    RoutineRole, build_routine_subagent_system, build_routine_system, create_routine_notify,
    default_routine_jobs, notification_case_text, notification_turn_id, parse_notification_turn_id,
    previous_day, routine_agenda, routine_runner, routine_runner_from_config,
    routine_runner_with_env, system_channel_of, without_routine_tools,
};
pub(crate) use runner::policy_rules;
pub use runner::{EnvLookup, LiveTurnRunner, RuntimeError, policy_from_config, system_prompt};
pub use runtime::{full_runner, full_runner_with_env};
pub use settings::{
    EmbedderChoice, MemoryChoice, MemoryEmbedderSnapshot, MemoryRerankerSnapshot, MemorySnapshot,
    RerankerChoice, SearchChoice, SettingsDeps, SettingsSnapshot, SttChoice, SttSnapshot,
    VoiceChoice, VoiceEngineChoice, VoiceModelsStatus, VoiceOpenAiChoice, VoiceOpenAiSnapshot,
    VoiceRuntimeSettings, VoiceSnapshot, apply_settings, read_search_choice, read_settings,
    read_stt_choice, read_telemetry_state, read_tuning_choice, read_voice_choice,
    write_search_choice, write_stt_choice, write_tuning_choice, write_voice_choice,
};
pub use system::{PromptOptions, runtime_system_prompt};
pub use todo_review::{
    TodoReviewDeps, TodoReviewNotification, TodoReviewOutcome, TodoReviewResult, TodoReviewer,
};
pub use tools::register_mcp_tools;
