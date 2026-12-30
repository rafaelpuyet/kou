use crate::voice::asr_local::{
    DEFAULT_STT_MODEL, asr_for, default_asr_loader, resolve_local_stt_model,
};
use crate::voice::audio::{AudioContainer, detect_container};
use crate::voice::audio_chunks::{ChunkLimits, split_audio_for_transcription};
use crate::voice::transcribe_decode::decode_with_seams;
pub use crate::voice::transcribe_decode::{AudioDecoderSeams, DecoderFn};
use crate::voice::transcribe_remote::transcribe_openai;
use crate::voice::transcribe_types::resolve_provider;
pub use crate::voice::transcribe_types::{
    LocalTranscribeOpts, SttProvider, TranscribeFailureReason, TranscribeOpts, TranscribeResult,
    TranscribeRuntimeSettings, stt_language,
};

const DETECTABLE_SAMPLES: usize = 4 * 16_000;
pub async fn transcribe_local_samples(
    samples: &[f32],
    opts: &LocalTranscribeOpts,
) -> Result<String, String> {
    if samples.is_empty() {
        return Err("empty audio: nothing to transcribe".to_owned());
    }
    let model = resolve_local_stt_model(opts.model.as_deref());
    let loader = opts.load.clone().unwrap_or_else(default_asr_loader);
    let pipeline = asr_for(&model, &loader, None).await?;
    let explicit = opts
        .language
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let language = match explicit {
        Some(language) => Some(language),
        None if samples.len() < DETECTABLE_SAMPLES => opts
            .likely_language
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty()),
        None => None,
    };
    let parts = pipeline
        .transcribe(samples, language, opts.signal.as_ref())
        .await?;
    let text = parts.join(" ");
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("local STT returned empty text".to_owned());
    }
    Ok(trimmed.to_owned())
}

pub async fn transcribe_local_bytes(
    audio: &[u8],
    opts: &LocalTranscribeOpts,
) -> Result<String, String> {
    let seams = opts.decoders.clone().unwrap_or_default();
    let samples = decode_with_seams(audio, &seams, false)?;
    if samples.is_empty() {
        return Err("empty audio: nothing to transcribe".to_owned());
    }
    transcribe_local_samples(&samples, opts).await
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AttemptName {
    Local,
    Openai,
}

impl AttemptName {
    fn label(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Openai => "openai",
        }
    }
}

async fn transcribe_whole(audio: &[u8], opts: &TranscribeOpts) -> Result<TranscribeResult, String> {
    if audio.is_empty() {
        return Err("empty audio: nothing to transcribe".to_owned());
    }
    let provider = resolve_provider(opts);
    let language = opts.language.as_deref().map(str::trim).unwrap_or("");
    let container = detect_container(audio);
    let remote_only = matches!(container, Some(AudioContainer::Mp4 | AudioContainer::Aac));
    let openai_base = opts.base_url.as_deref().map(str::trim).unwrap_or("");
    let openai_model = opts.model.as_deref().map(str::trim).unwrap_or("");
    let openai_configured = !openai_base.is_empty() && !openai_model.is_empty();
    let local_model = if provider == SttProvider::Local {
        let model = opts.model.as_deref().map(str::trim).unwrap_or("");
        if model.is_empty() {
            DEFAULT_STT_MODEL.to_owned()
        } else {
            model.to_owned()
        }
    } else {
        DEFAULT_STT_MODEL.to_owned()
    };
    let mut attempts: Vec<AttemptName> = Vec::new();
    let mut add = |attempt: AttemptName| {
        if attempts.contains(&attempt) {
            return;
        }
        if remote_only && attempt == AttemptName::Local {
            return;
        }
        attempts.push(attempt);
    };
    let chosen = match provider {
        SttProvider::Auto => {
            if openai_configured {
                AttemptName::Openai
            } else {
                AttemptName::Local
            }
        }
        SttProvider::Local => AttemptName::Local,
        SttProvider::Openai => AttemptName::Openai,
    };
    add(chosen);
    if opts.fallback != Some(false) {
        add(AttemptName::Local);
        if openai_configured {
            add(AttemptName::Openai);
        }
    }
    if attempts.is_empty() {
        return Ok(TranscribeResult::Degraded {
            reason: TranscribeFailureReason::UnsupportedFormat,
            message: "M4A/AAC audio needs an OpenAI-compatible STT provider: local STT only decodes WAV, Ogg/Opus and MP3. Configure a remote provider in Settings.".to_owned(),
        });
    }
    let key = opts.api_key.as_deref().map(str::trim).unwrap_or("");
    let mut failures: Vec<(String, String)> = Vec::new();
    for attempt in attempts {
        if let Some(signal) = &opts.signal {
            signal.throw_if_aborted()?;
        }
        let outcome = match attempt {
            AttemptName::Local => {
                let local_opts = LocalTranscribeOpts {
                    model: Some(local_model.clone()),
                    language: (!language.is_empty()).then(|| language.to_owned()),
                    likely_language: opts.likely_language.clone(),
                    signal: opts.signal.clone(),
                    load: opts.load_asr.clone(),
                    decoders: opts.decoders.clone(),
                };
                transcribe_local_bytes(audio, &local_opts).await
            }
            AttemptName::Openai => {
                transcribe_openai(audio, opts, key, openai_model, openai_base).await
            }
        };
        match outcome {
            Ok(text) => {
                return Ok(TranscribeResult::Ok {
                    text,
                    provider: Some(attempt.label().to_owned()),
                });
            }
            Err(message) => failures.push((attempt.label().to_owned(), message)),
        }
    }
    let details = failures
        .iter()
        .map(|(name, message)| format!("{name}: {message}"))
        .collect::<Vec<_>>()
        .join("; ");
    let all_empty = !failures.is_empty()
        && failures
            .iter()
            .all(|(_, message)| message.to_lowercase().ends_with("returned empty text"));
    if all_empty {
        return Ok(TranscribeResult::Degraded {
            reason: TranscribeFailureReason::NoSpeech,
            message: "no speech was recognized".to_owned(),
        });
    }
    let all_config_missing = failures.iter().all(|(_, message)| {
        let lower = message.to_lowercase();
        lower.contains("missing api key")
            || lower.contains("requires a base url")
            || lower.contains("requires a model")
    });
    let remote_hint = if remote_only {
        " M4A/AAC audio needs an OpenAI-compatible STT provider."
    } else {
        ""
    };
    Ok(TranscribeResult::Degraded {
        reason: if all_config_missing {
            TranscribeFailureReason::NoKey
        } else {
            TranscribeFailureReason::ProviderFailed
        },
        message: format!("Transcription failed ({details}).{remote_hint}"),
    })
}

/// Transcribes audio through the configured provider chain and returns text or a reason.
pub async fn transcribe_audio(
    audio: &[u8],
    opts: &TranscribeOpts,
) -> Result<TranscribeResult, String> {
    if audio.is_empty() {
        return Err("empty audio: nothing to transcribe".to_owned());
    }
    let filename = opts
        .filename
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("audio.wav");
    let seams = opts.decoders.clone().unwrap_or_default();
    let decoder = |bytes: &[u8]| decode_with_seams(bytes, &seams, true);
    let chunks =
        split_audio_for_transcription(audio, filename, &ChunkLimits::default(), Some(&decoder));
    if chunks.len() == 1 {
        let only = &chunks[0];
        let whole_opts = if only.bytes == audio {
            opts.clone()
        } else {
            let mut adjusted = opts.clone();
            adjusted.filename = Some(only.filename.clone());
            adjusted
        };
        return transcribe_whole(&only.bytes, &whole_opts).await;
    }
    let mut texts: Vec<String> = Vec::new();
    let mut provider: Option<String> = None;
    for chunk in &chunks {
        let mut chunk_opts = opts.clone();
        chunk_opts.filename = Some(chunk.filename.clone());
        let result = transcribe_whole(&chunk.bytes, &chunk_opts).await?;
        match result {
            TranscribeResult::Ok {
                text,
                provider: chunk_provider,
            } => {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    texts.push(trimmed.to_owned());
                }
                if provider.is_none() {
                    provider = chunk_provider;
                }
            }
            TranscribeResult::Degraded {
                reason: TranscribeFailureReason::NoSpeech,
                ..
            } => {
                continue;
            }
            other => return Ok(other),
        }
    }
    if texts.is_empty() {
        return Ok(TranscribeResult::Degraded {
            reason: TranscribeFailureReason::NoSpeech,
            message: "no speech was recognized".to_owned(),
        });
    }
    Ok(TranscribeResult::Ok {
        text: texts.join(" "),
        provider,
    })
}
