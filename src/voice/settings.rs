use crate::config::{Voice, VoiceFormat};

pub const DEFAULT_PHONON_PROVIDER: &str = "phonon";
pub const DEFAULT_SPEECH_LANGUAGE: &str = "en";
pub const DEFAULT_SPEECH_SPEED: f64 = 1.0;
pub const DEFAULT_OPENAI_VOICE: &str = "alloy";

/// Accepts a base URL with or without a trailing `/v1`: a bare host gets `/v1` appended,
/// while an explicit path (or a URL that already ends in `/v1`) is kept as given.
pub fn normalize_openai_base_url(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.to_ascii_lowercase().ends_with("/v1") {
        return trimmed.to_owned();
    }
    match url::Url::parse(trimmed) {
        Ok(parsed) => {
            let path = parsed.path();
            if path.is_empty() || path == "/" {
                format!("{trimmed}/v1")
            } else {
                trimmed.to_owned()
            }
        }
        Err(_) => trimmed.to_owned(),
    }
}

pub fn openai_endpoint(base_url: &str, path: &str) -> String {
    let base = normalize_openai_base_url(base_url);
    let suffix = if path.starts_with('/') {
        path.to_owned()
    } else {
        format!("/{path}")
    };
    format!("{base}{suffix}")
}

pub fn speech_format(raw: &str) -> VoiceFormat {
    match raw.trim().to_ascii_lowercase().as_str() {
        "wav" => VoiceFormat::Wav,
        _ => VoiceFormat::Mp3,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAiVoiceSettings {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub voice: String,
    pub format: VoiceFormat,
}

impl Default for OpenAiVoiceSettings {
    fn default() -> Self {
        Self {
            base_url: String::new(),
            api_key: String::new(),
            model: String::new(),
            voice: DEFAULT_OPENAI_VOICE.to_owned(),
            format: VoiceFormat::Mp3,
        }
    }
}

impl OpenAiVoiceSettings {
    pub fn normalized(&self) -> Self {
        let voice = self.voice.trim();
        Self {
            base_url: self.base_url.trim().to_owned(),
            api_key: self.api_key.trim().to_owned(),
            model: self.model.trim().to_owned(),
            voice: if voice.is_empty() {
                DEFAULT_OPENAI_VOICE.to_owned()
            } else {
                voice.to_owned()
            },
            format: self.format,
        }
    }
}

/// Validates the persisted voice section before an engine is invoked.
pub fn validate_voice(voice: &Voice) -> Result<(), String> {
    if voice.provider.trim().is_empty() {
        return Err("voice.provider must not be empty".to_owned());
    }
    if voice.language.trim().is_empty() {
        return Err("voice.language must not be empty".to_owned());
    }
    if !voice.speed.is_finite() || !(0.0..=3.0).contains(&voice.speed) || voice.speed == 0.0 {
        return Err("voice.speed must be greater than 0 and at most 3".to_owned());
    }
    for (name, provider) in &voice.providers {
        if provider.command.trim().is_empty() {
            return Err(format!("voice.providers.{name}.command must not be empty"));
        }
    }
    Ok(())
}
