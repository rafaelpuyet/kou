use std::collections::BTreeMap;
use std::sync::Arc;

use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};

use crate::voice::abort::AbortSignal;
use crate::voice::asr_local::AsrLoader;
use crate::voice::http::VoiceHttp;
use crate::voice::transcribe_decode::AudioDecoderSeams;
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SttProvider {
    Local,
    Openai,
    Auto,
}

impl SttProvider {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "local" => Some(Self::Local),
            "openai" => Some(Self::Openai),
            "auto" => Some(Self::Auto),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TranscribeFailureReason {
    NoKey,
    NoSpeech,
    ProviderFailed,
    UnsupportedFormat,
}

impl TranscribeFailureReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NoKey => "no-key",
            Self::NoSpeech => "no-speech",
            Self::ProviderFailed => "provider-failed",
            Self::UnsupportedFormat => "unsupported-format",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranscribeResult {
    Ok {
        text: String,
        provider: Option<String>,
    },
    Degraded {
        reason: TranscribeFailureReason,
        message: String,
    },
}

impl Serialize for TranscribeResult {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Ok { text, provider } => {
                let mut map = serializer.serialize_map(Some(3))?;
                map.serialize_entry("ok", &true)?;
                map.serialize_entry("text", text)?;
                if let Some(provider) = provider {
                    map.serialize_entry("provider", provider)?;
                }
                map.end()
            }
            Self::Degraded { reason, message } => {
                let mut map = serializer.serialize_map(Some(3))?;
                map.serialize_entry("ok", &false)?;
                map.serialize_entry("reason", reason.as_str())?;
                map.serialize_entry("message", message)?;
                map.end()
            }
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeRuntimeSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<SttProvider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub likely_language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
}

#[derive(Clone, Default)]
pub struct TranscribeOpts {
    pub filename: Option<String>,
    pub language: Option<String>,
    pub likely_language: Option<String>,
    pub api_key: Option<String>,
    pub env: Option<BTreeMap<String, String>>,
    pub model: Option<String>,
    pub base_url: Option<String>,
    pub http: Option<Arc<dyn VoiceHttp>>,
    pub provider: Option<SttProvider>,
    pub fallback: Option<bool>,
    pub load_asr: Option<AsrLoader>,
    pub decoders: Option<AudioDecoderSeams>,
    pub signal: Option<AbortSignal>,
}

impl From<&TranscribeRuntimeSettings> for TranscribeOpts {
    fn from(settings: &TranscribeRuntimeSettings) -> Self {
        Self {
            language: settings.language.clone(),
            likely_language: settings.likely_language.clone(),
            model: settings.model.clone(),
            base_url: settings.base_url.clone(),
            api_key: settings.api_key.clone(),
            provider: settings.provider,
            ..Self::default()
        }
    }
}

#[derive(Clone, Default)]
pub struct LocalTranscribeOpts {
    pub model: Option<String>,
    pub language: Option<String>,
    pub likely_language: Option<String>,
    pub signal: Option<AbortSignal>,
    pub load: Option<AsrLoader>,
    pub decoders: Option<AudioDecoderSeams>,
}

pub fn stt_language(env: Option<&BTreeMap<String, String>>) -> Option<String> {
    let value = match env {
        Some(source) => source.get("STT_LANGUAGE").cloned(),
        None => std::env::var("STT_LANGUAGE").ok(),
    }?;
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

pub(super) fn resolve_provider(opts: &TranscribeOpts) -> SttProvider {
    if let Some(provider) = opts.provider {
        return provider;
    }
    let from_env = match &opts.env {
        Some(source) => source
            .get("KOU_STT_PROVIDER")
            .cloned()
            .unwrap_or_else(|| std::env::var("KOU_STT_PROVIDER").unwrap_or_default()),
        None => std::env::var("KOU_STT_PROVIDER").unwrap_or_default(),
    };
    SttProvider::parse(&from_env).unwrap_or(SttProvider::Local)
}
