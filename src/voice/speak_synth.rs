use std::path::Path;

use crate::config::VoiceFormat;
use crate::voice::http::default_http;
use crate::voice::speak_engines::{
    AttemptFailure, VoiceRuntimeDeps, aggregate_failures, attempt_providers, run_attempt,
    synthesize_openai_bytes, to_wav_bytes,
};
use crate::voice::speak_types::{
    SpeechFormat, TtsFailureReason, TtsResult, VoiceSettings, open_ai_voice_settings,
};
use crate::voice::spoken_text::spoken_text;

const MAX_TEXT_UNITS: usize = 5000;

#[derive(Debug, Clone, Default)]
pub struct SpeakInput {
    pub voice: Option<String>,
    pub language: Option<String>,
    pub provider: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpeechAudio {
    pub audio: Vec<u8>,
    pub format: SpeechFormat,
}

fn clipped(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

fn text_units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Picks the engine and synthesizes; every engine returns the same shape.
pub async fn synthesize(
    text: &str,
    input: &SpeakInput,
    settings: &VoiceSettings,
    dir: &Path,
    deps: &VoiceRuntimeDeps,
) -> Result<TtsResult, String> {
    let clean = spoken_text(text);
    if clean.is_empty() {
        return Err("nothing to pronounce in the text".to_owned());
    }
    if text_units(&clean) > MAX_TEXT_UNITS {
        return Err(format!(
            "text of {} chars exceeds the 5000 max",
            text_units(&clean)
        ));
    }
    let candidate = input
        .provider
        .as_deref()
        .unwrap_or(settings.provider.as_str());
    let chosen = match candidate.trim() {
        "" => "phonon",
        value => value,
    };
    let openai_format = open_ai_voice_settings(settings).format;
    let mut failures: Vec<AttemptFailure> = Vec::new();
    for provider in attempt_providers(chosen, settings, true) {
        let outcome = run_attempt(
            &provider,
            &clean,
            (&input.voice, &input.language),
            settings,
            dir,
            deps,
            openai_format,
        )
        .await;
        match outcome {
            Ok(result) => return Ok(TtsResult::Ok(result)),
            Err(failure) => failures.push(failure),
        }
    }
    Ok(TtsResult::Degraded(aggregate_failures(&failures)))
}

/// Test button: runs only the selected engine so failures are not hidden by fallback.
pub async fn test_synthesize(
    text: &str,
    settings: &VoiceSettings,
    dir: &Path,
    deps: &VoiceRuntimeDeps,
) -> Result<SpeechAudio, String> {
    let clean = spoken_text(text);
    if clean.is_empty() {
        return Err("nothing to pronounce in the text".to_owned());
    }
    if text_units(&clean) > MAX_TEXT_UNITS {
        return Err(format!(
            "text of {} chars exceeds the 5000 max",
            text_units(&clean)
        ));
    }
    let chosen = match settings.provider.trim() {
        "" => "phonon",
        value => value,
    };
    let openai_format = open_ai_voice_settings(settings).format;
    let outcome = run_attempt(
        chosen,
        &clean,
        (&None, &None),
        settings,
        dir,
        deps,
        openai_format,
    )
    .await;
    let result = match outcome {
        Ok(result) => result,
        Err(failure) => return Err(failure.message),
    };
    let read = tokio::fs::read(&result.path).await;
    let _ = tokio::fs::remove_file(&result.path).await;
    match read {
        Ok(audio) => Ok(SpeechAudio {
            audio,
            format: result.format,
        }),
        Err(error) => Err(format!("could not read the synthesized audio ({error})")),
    }
}

/// Raw audio bytes for the live call: always WAV, whatever engine is selected.
pub async fn synthesize_voice_bytes(
    text: &str,
    settings: &VoiceSettings,
    dir: &Path,
    deps: &VoiceRuntimeDeps,
) -> Result<SpeechAudio, String> {
    let clean = spoken_text(text);
    if clean.is_empty() {
        return Err("nothing to pronounce in the text".to_owned());
    }
    let chosen = match settings.provider.trim() {
        "" => "phonon",
        value => value,
    };
    let mut failures: Vec<AttemptFailure> = Vec::new();
    for provider in attempt_providers(chosen, settings, true) {
        if provider == "openai" {
            let http = deps.http.clone().unwrap_or_else(default_http);
            match synthesize_openai_bytes(&clean, settings, VoiceFormat::Wav, http).await {
                Ok((audio, _, _)) => {
                    return Ok(SpeechAudio {
                        audio,
                        format: VoiceFormat::Wav,
                    });
                }
                Err(error) => {
                    failures.push(AttemptFailure {
                        reason: TtsFailureReason::ProviderFailed,
                        message: format!(
                            "the OpenAI-compatible voice failed ({})",
                            clipped(&error, 300)
                        ),
                    });
                    continue;
                }
            }
        }
        let outcome = run_attempt(
            &provider,
            &clean,
            (&None, &None),
            settings,
            dir,
            deps,
            VoiceFormat::Wav,
        )
        .await;
        let result = match outcome {
            Ok(result) => result,
            Err(failure) => {
                failures.push(failure);
                continue;
            }
        };
        let prepared = async {
            let bytes = tokio::fs::read(&result.path)
                .await
                .map_err(|error| error.to_string())?;
            to_wav_bytes(&bytes, result.format, dir).await
        }
        .await;
        let _ = tokio::fs::remove_file(&result.path).await;
        match prepared {
            Ok(audio) => {
                return Ok(SpeechAudio {
                    audio,
                    format: VoiceFormat::Wav,
                });
            }
            Err(error) => {
                failures.push(AttemptFailure {
                    reason: TtsFailureReason::ProviderFailed,
                    message: format!(
                        "could not prepare WAV audio from {provider} ({})",
                        clipped(&error, 300)
                    ),
                });
            }
        }
    }
    Err(aggregate_failures(&failures).message)
}
