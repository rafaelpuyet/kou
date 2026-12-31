pub use crate::voice::phonon_runtime::{
    PhononRequest, PhononRunner, PhononTarget, phonon_assets_cached, run_phonon, warm_phonon,
};
pub use crate::voice::settings::{OpenAiVoiceSettings, openai_endpoint};
pub use crate::voice::speak_engines::{
    AttemptFailure, VoiceRuntimeDeps, aggregate_failures, attempt_providers,
    synthesize_openai_bytes,
};
pub use crate::voice::speak_synth::{
    SpeakInput, SpeechAudio, synthesize, synthesize_voice_bytes, test_synthesize,
};
pub use crate::voice::speak_tool::{SettingsSource, SpeakTool, SpeakToolDeps};
pub use crate::voice::speak_types::{
    DEFAULT_PHONON_VOICE, DEFAULT_SPEECH_LANGUAGE, DEFAULT_SPEECH_SPEED, SpeechFormat, TtsDegraded,
    TtsFailureReason, TtsOk, TtsResult, VoiceSettings, open_ai_voice_settings,
};

/// Builds the default voice settings, optionally replacing individual values.
pub fn default_voice_settings() -> VoiceSettings {
    VoiceSettings::default()
}
