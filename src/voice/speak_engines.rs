use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::json;

use crate::config::VoiceFormat;
use crate::voice::http::{VoiceHttp, VoiceHttpRequest, default_http};
use crate::voice::phonon_release::phonon_choice;
use crate::voice::phonon_resident::resident_phonon;
use crate::voice::phonon_runtime::PhononRunner;
use crate::voice::settings::openai_endpoint;
use crate::voice::speak_command::synthesize_command_attempt;
use crate::voice::speak_types::{
    SpeechFormat, TtsDegraded, TtsFailureReason, TtsOk, VoiceSettings, format_name,
    open_ai_voice_settings,
};

pub use crate::voice::speak_command::to_wav_bytes;

#[derive(Clone, Default)]
pub struct VoiceRuntimeDeps {
    pub phonon: Option<PhononRunner>,
    pub http: Option<Arc<dyn VoiceHttp>>,
    /// Test seam for the external engine deadline; defaults to one minute.
    pub command_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttemptFailure {
    pub reason: TtsFailureReason,
    pub message: String,
}

pub type AttemptOutcome = Result<TtsOk, AttemptFailure>;

pub(crate) fn clipped(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

pub(crate) fn short_id() -> String {
    format!("{:08x}", rand::random::<u32>())
}

fn local_audio_path(dir: &Path, format: SpeechFormat) -> PathBuf {
    let date = chrono::Utc::now().format("%Y-%m-%d");
    dir.join("voice")
        .join(format!("tts-{date}-{}.{}", short_id(), format_name(format)))
}

async fn save_audio(
    dir: &Path,
    bytes: &[u8],
    format: SpeechFormat,
) -> Result<(PathBuf, usize), String> {
    let path = local_audio_path(dir, format);
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| error.to_string())?;
    }
    tokio::fs::write(&path, bytes)
        .await
        .map_err(|error| error.to_string())?;
    Ok((path, bytes.len()))
}

pub fn default_phonon_runner() -> PhononRunner {
    if std::env::var_os("NODE_TEST_CONTEXT").is_some() {
        return Arc::new(|_| {
            Box::pin(async {
                Err("the local voice is disabled in tests; inject a Phonon test runner".to_owned())
            })
        });
    }
    let resident = resident_phonon();
    Arc::new(move |request| {
        let resident = Arc::clone(&resident);
        Box::pin(async move { resident.run_aside(request).await })
    })
}

async fn synthesize_phonon_attempt(
    text: &str,
    settings: &VoiceSettings,
    dir: &Path,
    deps: &VoiceRuntimeDeps,
    input: (&Option<String>, &Option<String>),
) -> AttemptOutcome {
    let (input_voice, input_language) = input;
    let (chosen_language, chosen_voice) = phonon_choice(
        input_language.as_deref().unwrap_or(&settings.language),
        &settings.voice,
    );
    let language = input_language
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or(chosen_language);
    let voice = match input_voice {
        Some(value) => value.trim().to_owned(),
        None => chosen_voice,
    };
    let output = local_audio_path(dir, VoiceFormat::Wav);
    if let Some(parent) = output.parent()
        && let Err(error) = tokio::fs::create_dir_all(parent).await
    {
        return Err(AttemptFailure {
            reason: TtsFailureReason::ProviderFailed,
            message: format!(
                "the local voice failed ({})",
                clipped(&error.to_string(), 300)
            ),
        });
    }
    let runner = deps.phonon.clone().unwrap_or_else(default_phonon_runner);
    let request = crate::voice::phonon_runtime::PhononRequest {
        data_dir: dir.to_path_buf(),
        language: language.clone(),
        voice: voice.clone(),
        text: text.to_owned(),
        speed: settings.speed,
        output: output.clone(),
    };
    let result = runner(request).await;
    let outcome: Result<TtsOk, String> = async {
        let result = result?;
        let bytes = tokio::fs::read(&output)
            .await
            .map_err(|error| error.to_string())?;
        if bytes.is_empty() {
            return Err("the local voice returned no audio".to_owned());
        }
        let raw = if !result.voice.is_empty() {
            result.voice
        } else if !voice.is_empty() {
            voice
        } else {
            "default".to_owned()
        };
        let spoken = raw.trim();
        Ok(TtsOk {
            path: output.to_string_lossy().into_owned(),
            bytes: bytes.len(),
            voice: format!("{spoken}/{language}"),
            provider: "phonon".to_owned(),
            format: VoiceFormat::Wav,
        })
    }
    .await;
    outcome.map_err(|error| AttemptFailure {
        reason: TtsFailureReason::ProviderFailed,
        message: format!("the local voice failed ({})", clipped(&error, 300)),
    })
}

pub async fn synthesize_openai_bytes(
    text: &str,
    settings: &VoiceSettings,
    format: SpeechFormat,
    http: Arc<dyn VoiceHttp>,
) -> Result<(Vec<u8>, String, SpeechFormat), String> {
    let cfg = open_ai_voice_settings(settings);
    if cfg.base_url.is_empty() {
        return Err("OpenAI-compatible TTS requires a base URL".to_owned());
    }
    if cfg.model.is_empty() {
        return Err("OpenAI-compatible TTS requires a model".to_owned());
    }
    let mut headers = vec![("content-type".to_owned(), "application/json".to_owned())];
    if !cfg.api_key.is_empty() {
        headers.push((
            "Authorization".to_owned(),
            format!("Bearer {}", cfg.api_key),
        ));
    }
    let body = json!({
        "model": cfg.model,
        "input": text,
        "voice": cfg.voice,
        "response_format": format_name(format),
    })
    .to_string();
    let request = VoiceHttpRequest {
        url: openai_endpoint(&cfg.base_url, "/audio/speech"),
        headers,
        body: body.into_bytes(),
    };
    let response = http.send(request).await?;
    if !(200..300).contains(&response.status) {
        let detail = String::from_utf8_lossy(&response.body);
        let detail = clipped(&detail, 500);
        return Err(if detail.is_empty() {
            format!("OpenAI-compatible TTS HTTP {}", response.status)
        } else {
            format!("OpenAI-compatible TTS HTTP {}: {detail}", response.status)
        });
    }
    if response.body.is_empty() {
        return Err("OpenAI-compatible TTS returned no audio".to_owned());
    }
    Ok((response.body, cfg.voice, format))
}

async fn synthesize_openai_attempt(
    text: &str,
    settings: &VoiceSettings,
    dir: &Path,
    format: SpeechFormat,
    deps: &VoiceRuntimeDeps,
) -> AttemptOutcome {
    let http = deps.http.clone().unwrap_or_else(default_http);
    let outcome = async {
        let (audio, voice, actual) = synthesize_openai_bytes(text, settings, format, http).await?;
        let (path, bytes) = save_audio(dir, &audio, actual).await?;
        Ok::<TtsOk, String>(TtsOk {
            path: path.to_string_lossy().into_owned(),
            bytes,
            voice,
            provider: "openai".to_owned(),
            format: actual,
        })
    }
    .await;
    outcome.map_err(|error| AttemptFailure {
        reason: TtsFailureReason::ProviderFailed,
        message: format!(
            "the OpenAI-compatible voice failed ({})",
            clipped(&error, 300)
        ),
    })
}

fn openai_configured(settings: &VoiceSettings) -> bool {
    let cfg = open_ai_voice_settings(settings);
    !cfg.base_url.is_empty() && !cfg.model.is_empty()
}

/// Ordered provider names: chosen first, then local Phonon, then a configured remote.
pub fn attempt_providers(chosen: &str, settings: &VoiceSettings, fallback: bool) -> Vec<String> {
    let mut list = Vec::new();
    let mut add = |name: &str| {
        if !name.is_empty() && !list.iter().any(|entry: &String| entry == name) {
            list.push(name.to_owned());
        }
    };
    add(chosen);
    if fallback {
        add("phonon");
        if openai_configured(settings) {
            add("openai");
        }
    }
    list
}

pub async fn run_attempt(
    provider: &str,
    text: &str,
    input: (&Option<String>, &Option<String>),
    settings: &VoiceSettings,
    dir: &Path,
    deps: &VoiceRuntimeDeps,
    openai_format: SpeechFormat,
) -> AttemptOutcome {
    if provider == "edge" {
        return Err(crate::voice::speak_command::is_edge_removed());
    }
    if provider == "phonon" {
        return synthesize_phonon_attempt(text, settings, dir, deps, input).await;
    }
    if provider == "openai" {
        return synthesize_openai_attempt(text, settings, dir, openai_format, deps).await;
    }
    synthesize_command_attempt(provider, text, settings, dir, deps).await
}

pub fn aggregate_failures(failures: &[AttemptFailure]) -> TtsDegraded {
    let details = failures
        .iter()
        .map(|failure| failure.message.as_str())
        .filter(|message| !message.trim().is_empty())
        .collect::<Vec<_>>()
        .join("; ");
    TtsDegraded {
        reason: failures
            .first()
            .map(|failure| failure.reason)
            .unwrap_or(TtsFailureReason::ProviderFailed),
        message: format!("Voice synthesis failed ({details})"),
    }
}
