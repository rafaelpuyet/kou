use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

use crate::voice::provisioning::{VoiceModelsStatus, VoicePrepareOptions};
use crate::voice::settings::OpenAiVoiceSettings;
use crate::voice::speak_synth::{SpeechAudio, test_synthesize};
use crate::voice::speak_types::{SpeechFormat, VoiceSettings, open_ai_voice_settings};
use crate::voice::transcribe_core::{
    SttProvider, TranscribeOpts, TranscribeResult, TranscribeRuntimeSettings, transcribe_audio,
};

pub type RunSpeak = Arc<
    dyn Fn(String, VoiceSettings, PathBuf) -> BoxFuture<'static, Result<SpeechAudio, String>>
        + Send
        + Sync,
>;
pub type RunTranscribe = Arc<
    dyn Fn(Vec<u8>, TranscribeOpts) -> BoxFuture<'static, Result<TranscribeResult, String>>
        + Send
        + Sync,
>;

fn deserialize_optional_object<'de, D>(deserializer: D) -> Result<Option<Value>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    match &value {
        None | Some(Value::Object(_)) => Ok(value),
        Some(_) => Err(serde::de::Error::custom("settings must be an object")),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoicePrepareRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stt_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tts: Option<bool>,
}

impl From<VoicePrepareRequest> for VoicePrepareOptions {
    fn from(request: VoicePrepareRequest) -> Self {
        VoicePrepareOptions {
            stt_model: request.stt_model,
            tts: request.tts,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceTestRequest {
    pub text: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_object"
    )]
    pub settings: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VoiceTestTranscribeRequest {
    pub audio_base64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_object"
    )]
    pub settings: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum VoiceTestResult {
    Ok {
        audio: Vec<u8>,
        format: SpeechFormat,
    },
    Failed {
        error: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum TranscribeTestResult {
    Ok {
        text: String,
        provider: Option<String>,
    },
    Failed {
        error: String,
    },
}

impl Serialize for TranscribeTestResult {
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
            Self::Failed { error } => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("ok", &false)?;
                map.serialize_entry("error", error)?;
                map.end()
            }
        }
    }
}

pub struct VoiceHandlersDeps {
    pub data_dir: PathBuf,
    pub voice_settings: Arc<dyn Fn() -> VoiceSettings + Send + Sync>,
    pub stt_settings: Arc<dyn Fn() -> TranscribeRuntimeSettings + Send + Sync>,
    pub models: Arc<dyn Fn() -> VoiceModelsStatus + Send + Sync>,
    pub prepare: Option<Arc<dyn Fn(VoicePrepareOptions) -> VoiceModelsStatus + Send + Sync>>,
    pub run_speak: Option<RunSpeak>,
    pub run_transcribe: Option<RunTranscribe>,
}

pub struct VoiceHandlers {
    deps: VoiceHandlersDeps,
    speak: RunSpeak,
    transcribe: RunTranscribe,
}

fn trim_or(value: Option<&Value>, fallback: &str) -> String {
    match value {
        Some(Value::String(text)) => text.trim().to_owned(),
        _ => fallback.to_owned(),
    }
}

pub fn merge_voice_test_settings(base: &VoiceSettings, draft: &Value) -> VoiceSettings {
    let draft_object = draft.as_object();
    let has = |key: &str| draft_object.is_some_and(|map| map.contains_key(key));
    let value = |key: &str| draft_object.and_then(|map| map.get(key));
    let base_openai = open_ai_voice_settings(base);
    let openai_draft = value("openai").and_then(Value::as_object);
    let openai_has = |key: &str| openai_draft.is_some_and(|map| map.contains_key(key));
    let openai_value = |key: &str| openai_draft.and_then(|map| map.get(key));
    let format = match openai_value("format").and_then(Value::as_str) {
        Some("wav") => crate::config::VoiceFormat::Wav,
        Some("mp3") => crate::config::VoiceFormat::Mp3,
        _ => base_openai.format,
    };
    let speed = match value("speed").and_then(Value::as_f64) {
        Some(speed) if speed.is_finite() => speed.clamp(0.5, 3.0),
        _ => base.speed,
    };
    let provider = {
        let candidate = trim_or(value("provider"), &base.provider);
        if candidate.is_empty() {
            base.provider.clone()
        } else {
            candidate
        }
    };
    let voice = if has("voice") {
        trim_or(value("voice"), "")
    } else {
        base.voice.clone()
    };
    let language = if has("language") {
        let candidate = trim_or(value("language"), &base.language);
        if candidate.is_empty() {
            base.language.clone()
        } else {
            candidate
        }
    } else {
        base.language.clone()
    };
    let openai = OpenAiVoiceSettings {
        base_url: if openai_has("baseUrl") {
            trim_or(openai_value("baseUrl"), "")
        } else {
            base_openai.base_url.clone()
        },
        api_key: if openai_has("apiKey") {
            trim_or(openai_value("apiKey"), "")
        } else {
            base_openai.api_key.clone()
        },
        model: if openai_has("model") {
            trim_or(openai_value("model"), "")
        } else {
            base_openai.model.clone()
        },
        voice: if openai_has("voice") {
            let candidate = trim_or(openai_value("voice"), "");
            if candidate.is_empty() {
                "alloy".to_owned()
            } else {
                candidate
            }
        } else {
            base_openai.voice.clone()
        },
        format,
    };
    VoiceSettings {
        provider,
        voice,
        language,
        speed,
        providers: base.providers.clone(),
        openai,
    }
}

pub fn merge_stt_test_settings(
    base: &TranscribeRuntimeSettings,
    draft: &Value,
) -> TranscribeRuntimeSettings {
    let mut out = base.clone();
    let Some(object) = draft.as_object() else {
        return out;
    };
    if let Some(Value::String(provider)) = object.get("provider")
        && let Some(parsed) = SttProvider::parse(provider)
    {
        out.provider = Some(parsed);
    }
    for (key, slot) in [
        ("language", &mut out.language),
        ("model", &mut out.model),
        ("baseUrl", &mut out.base_url),
        ("apiKey", &mut out.api_key),
    ] {
        if let Some(Value::String(value)) = object.get(key) {
            *slot = Some(value.trim().to_owned());
        }
    }
    out
}

impl VoiceHandlers {
    pub fn new(deps: VoiceHandlersDeps) -> Self {
        let speak: RunSpeak = deps.run_speak.clone().unwrap_or_else(|| {
            Arc::new(|text, settings, dir| {
                Box::pin(async move {
                    test_synthesize(
                        &text,
                        &settings,
                        &dir,
                        &crate::voice::speak_engines::VoiceRuntimeDeps::default(),
                    )
                    .await
                })
            })
        });
        let transcribe: RunTranscribe = deps.run_transcribe.clone().unwrap_or_else(|| {
            Arc::new(|audio, opts| Box::pin(async move { transcribe_audio(&audio, &opts).await }))
        });
        Self {
            deps,
            speak,
            transcribe,
        }
    }

    pub async fn test_speak(&self, text: &str, draft: &Value) -> VoiceTestResult {
        let clean = text.trim();
        if clean.is_empty() {
            return VoiceTestResult::Failed {
                error: "nothing to pronounce in the text".to_owned(),
            };
        }
        let units = clean.encode_utf16().count();
        if units > 5000 {
            return VoiceTestResult::Failed {
                error: format!("text of {units} chars exceeds the 5000 max"),
            };
        }
        let effective = merge_voice_test_settings(&(self.deps.voice_settings)(), draft);
        match (self.speak)(clean.to_owned(), effective, self.deps.data_dir.clone()).await {
            Ok(audio) => VoiceTestResult::Ok {
                audio: audio.audio,
                format: audio.format,
            },
            Err(error) => VoiceTestResult::Failed { error },
        }
    }

    pub async fn test_transcribe(
        &self,
        audio: &[u8],
        filename: &str,
        draft: &Value,
    ) -> TranscribeTestResult {
        if audio.is_empty() {
            return TranscribeTestResult::Failed {
                error: "empty audio: nothing to transcribe".to_owned(),
            };
        }
        let effective = merge_stt_test_settings(&(self.deps.stt_settings)(), draft);
        let mut opts = TranscribeOpts::from(&effective);
        let name = filename.trim();
        opts.filename = Some(if name.is_empty() {
            "test.wav".to_owned()
        } else {
            name.to_owned()
        });
        opts.fallback = Some(false);
        match (self.transcribe)(audio.to_vec(), opts).await {
            Ok(TranscribeResult::Ok { text, provider }) => {
                TranscribeTestResult::Ok { text, provider }
            }
            Ok(TranscribeResult::Degraded { message, .. }) => {
                TranscribeTestResult::Failed { error: message }
            }
            Err(error) => TranscribeTestResult::Failed { error },
        }
    }

    pub fn prepare(&self, opts: VoicePrepareOptions) -> VoiceModelsStatus {
        match &self.deps.prepare {
            Some(prepare) => prepare(opts),
            None => (self.deps.models)(),
        }
    }

    pub fn prepare_request(&self, request: VoicePrepareRequest) -> VoiceModelsStatus {
        self.prepare(request.into())
    }
}

pub fn create_voice_handlers(deps: VoiceHandlersDeps) -> VoiceHandlers {
    VoiceHandlers::new(deps)
}

pub fn json_for_speak_result(result: &VoiceTestResult) -> Value {
    match result {
        VoiceTestResult::Ok { .. } => serde_json::json!({"ok": true}),
        VoiceTestResult::Failed { error } => serde_json::json!({"ok": false, "error": error}),
    }
}
