//! Voice and transcription runtime settings derived from config and persisted choices.
use std::collections::BTreeMap;

use crate::app::app_state::AppState;
use crate::app::settings::{VoiceEngineChoice, VoiceOpenAiRuntime, VoiceRuntimeSettings};
use crate::config::Config;

fn normalize_provider(value: &str) -> String {
    let provider = value.trim();
    if provider.is_empty() || provider == "supertonic" {
        "phonon".to_owned()
    } else {
        provider.to_owned()
    }
}

/// Merges the configured voice base with the live persisted choice.
pub fn voice_runtime_settings(config: &Config, state: &AppState) -> VoiceRuntimeSettings {
    let choice = &state.voice_choice;
    let provider = normalize_provider(choice.provider.as_deref().unwrap_or(&config.voice.provider));
    let mut providers: BTreeMap<String, VoiceEngineChoice> = config
        .voice
        .providers
        .iter()
        .map(|(name, entry)| {
            (
                name.clone(),
                VoiceEngineChoice {
                    command: entry.command.clone(),
                    args: entry.args.clone(),
                    format: match entry.format {
                        crate::config::VoiceFormat::Mp3 => "mp3".to_owned(),
                        crate::config::VoiceFormat::Wav => "wav".to_owned(),
                    },
                },
            )
        })
        .collect();
    if let Some(extra) = &choice.providers {
        providers.extend(extra.clone());
    }
    let openai = match &choice.openai {
        Some(remote) => VoiceOpenAiRuntime {
            base_url: remote.base_url.clone().unwrap_or_default(),
            api_key: remote.api_key.clone().unwrap_or_default(),
            model: remote.model.clone().unwrap_or_default(),
            voice: remote.voice.clone().unwrap_or_else(|| "alloy".to_owned()),
            format: remote.format.clone().unwrap_or_else(|| "mp3".to_owned()),
        },
        None => VoiceOpenAiRuntime::default(),
    };
    VoiceRuntimeSettings {
        provider,
        voice: choice
            .voice
            .clone()
            .unwrap_or_else(|| config.voice.voice.trim().to_owned()),
        language: choice
            .language
            .clone()
            .unwrap_or_else(|| config.voice.language.clone()),
        speed: choice.speed.unwrap_or(config.voice.speed),
        providers,
        openai,
    }
}

/// Resolves the effective transcription provider: persisted choice, then env, then local.
pub fn stt_runtime_provider(config: &Config, state: &AppState) -> String {
    let _ = config;
    match state.stt_choice.provider.as_deref() {
        Some(provider) if ["local", "openai", "auto"].contains(&provider) => provider.to_owned(),
        Some(_) => "local".to_owned(),
        None => {
            let raw = std::env::var("KOU_STT_PROVIDER")
                .unwrap_or_default()
                .trim()
                .to_lowercase();
            if ["local", "openai", "auto"].contains(&raw.as_str()) {
                raw
            } else {
                "local".to_owned()
            }
        }
    }
}

/// Likely language prefix of the spoken voice language (e.g. `es-MX` -> `es`).
pub fn spoken_language_prefix(config: &Config, state: &AppState) -> Option<String> {
    let language = state
        .voice_choice
        .language
        .clone()
        .unwrap_or_else(|| config.voice.language.clone());
    language
        .split(['-', '_'])
        .next()
        .filter(|prefix| !prefix.is_empty())
        .map(str::to_owned)
}
