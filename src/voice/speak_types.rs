use std::collections::BTreeMap;

use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};

use crate::config::{Voice, VoiceFormat, VoiceProvider};
use crate::voice::settings::{DEFAULT_OPENAI_VOICE, OpenAiVoiceSettings};

pub use crate::voice::settings::{DEFAULT_SPEECH_LANGUAGE, DEFAULT_SPEECH_SPEED};

pub const DEFAULT_PHONON_VOICE: &str = "";

pub type SpeechFormat = VoiceFormat;

pub fn format_name(format: SpeechFormat) -> &'static str {
    match format {
        SpeechFormat::Mp3 => "mp3",
        SpeechFormat::Wav => "wav",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSettings {
    pub provider: String,
    pub voice: String,
    pub language: String,
    pub speed: f64,
    #[serde(default)]
    pub providers: BTreeMap<String, VoiceProvider>,
    #[serde(default)]
    pub openai: OpenAiVoiceSettings,
}

impl Default for VoiceSettings {
    fn default() -> Self {
        Self {
            provider: "phonon".to_owned(),
            voice: DEFAULT_PHONON_VOICE.to_owned(),
            language: DEFAULT_SPEECH_LANGUAGE.to_owned(),
            speed: DEFAULT_SPEECH_SPEED,
            providers: BTreeMap::new(),
            openai: OpenAiVoiceSettings::default(),
        }
    }
}

impl VoiceSettings {
    pub fn from_config(voice: &Voice) -> Self {
        Self {
            provider: voice.provider.clone(),
            voice: voice.voice.clone(),
            language: voice.language.clone(),
            speed: voice.speed,
            providers: voice.providers.clone(),
            openai: OpenAiVoiceSettings::default(),
        }
    }
}

pub fn open_ai_voice_settings(settings: &VoiceSettings) -> OpenAiVoiceSettings {
    let source = &settings.openai;
    OpenAiVoiceSettings {
        base_url: source.base_url.trim().to_owned(),
        api_key: source.api_key.trim().to_owned(),
        model: source.model.trim().to_owned(),
        voice: {
            let voice = source.voice.trim();
            if voice.is_empty() {
                DEFAULT_OPENAI_VOICE.to_owned()
            } else {
                voice.to_owned()
            }
        },
        format: source.format,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TtsFailureReason {
    EngineUnavailable,
    ProviderFailed,
}

impl TtsFailureReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::EngineUnavailable => "engine-unavailable",
            Self::ProviderFailed => "provider-failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TtsOk {
    pub path: String,
    pub bytes: usize,
    pub voice: String,
    pub provider: String,
    pub format: SpeechFormat,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TtsDegraded {
    pub reason: TtsFailureReason,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TtsResult {
    Ok(TtsOk),
    Degraded(TtsDegraded),
}

impl Serialize for TtsResult {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Ok(result) => {
                let mut map = serializer.serialize_map(Some(7))?;
                map.serialize_entry("ok", &true)?;
                map.serialize_entry("path", &result.path)?;
                map.serialize_entry("bytes", &result.bytes)?;
                map.serialize_entry("voice", &result.voice)?;
                map.serialize_entry("provider", &result.provider)?;
                map.serialize_entry("format", format_name(result.format))?;
                map.end()
            }
            Self::Degraded(result) => {
                let mut map = serializer.serialize_map(Some(3))?;
                map.serialize_entry("ok", &false)?;
                map.serialize_entry("reason", result.reason.as_str())?;
                map.serialize_entry("message", &result.message)?;
                map.end()
            }
        }
    }
}
