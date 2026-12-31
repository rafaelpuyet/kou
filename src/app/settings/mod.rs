//! Live settings: persisted choices, strict validation, snapshot and atomic application.
pub mod apply;
mod search;
pub mod snapshot;
pub mod store;
pub mod validate;

pub use apply::apply_settings;
pub use snapshot::{
    MemoryChoice, MemoryEmbedderSnapshot, MemoryRerankerSnapshot, MemorySnapshot, SettingsDeps,
    SettingsSnapshot, SttSnapshot, VoiceModelsStatus, VoiceOpenAiRuntime, VoiceOpenAiSnapshot,
    VoiceRuntimeSettings, VoiceSnapshot, default_memory, idle_memory_models, idle_voice_models,
    read_settings,
};
pub use store::{
    EmbedderChoice, RerankerChoice, SearchChoice, SttChoice, TelemetryState, TuningChoice,
    VoiceChoice, VoiceEngineChoice, VoiceOpenAiChoice, read_search_choice, read_stt_choice,
    read_telemetry_state, read_tuning_choice, read_voice_choice, write_search_choice,
    write_stt_choice, write_telemetry_state, write_tuning_choice, write_voice_choice,
};
pub use validate::{
    STT_PROVIDERS, stt_provider_from_env, validate_memory_patch, validate_stt_patch,
    validate_telemetry_patch, validate_voice_patch,
};
