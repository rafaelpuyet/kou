use std::collections::BTreeMap;
use std::sync::Arc;

use base64::Engine;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use crate::tools::registry::{Tool, ToolError, ToolOutput};
use crate::voice::asr_local::AsrLoader;
use crate::voice::http::VoiceHttp;
use crate::voice::transcribe_core::{
    AudioDecoderSeams, SttProvider, TranscribeOpts, TranscribeRuntimeSettings, stt_language,
    transcribe_audio,
};

const DESCRIPTION: &str = "Transcribes audio to text using the local STT model or an OpenAI-compatible transcription endpoint, with automatic fallback. Pass the file's path; base64 audio is still accepted. Returns a concrete failure message when no provider can transcribe it.";

pub type ReadAudioFn =
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<Vec<u8>, String>> + Send + Sync>;

#[derive(Clone, Default)]
pub struct TranscribeToolDeps {
    pub api_key: Option<String>,
    pub env: Option<BTreeMap<String, String>>,
    pub model: Option<String>,
    pub base_url: Option<String>,
    pub http: Option<Arc<dyn VoiceHttp>>,
    pub provider: Option<SttProvider>,
    pub settings: Option<Arc<dyn Fn() -> TranscribeRuntimeSettings + Send + Sync>>,
    pub load_asr: Option<AsrLoader>,
    pub decoders: Option<AudioDecoderSeams>,
    pub read_audio: Option<ReadAudioFn>,
}

pub struct TranscribeTool {
    deps: TranscribeToolDeps,
}

impl TranscribeTool {
    pub fn new(deps: TranscribeToolDeps) -> Self {
        Self { deps }
    }
}

pub fn create_transcribe_tool(deps: TranscribeToolDeps) -> TranscribeTool {
    TranscribeTool::new(deps)
}

fn lenient_base64_decode(value: &str) -> Vec<u8> {
    let filtered: String = value
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '+' | '/' | '=')
        })
        .collect();
    base64::engine::general_purpose::STANDARD
        .decode(filtered)
        .unwrap_or_default()
}

fn default_read_audio(path: String) -> BoxFuture<'static, Result<Vec<u8>, String>> {
    Box::pin(async move {
        match tokio::fs::read(&path).await {
            Ok(bytes) => Ok(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Err(format!("audio file not found: {path}"))
            }
            Err(error) => Err(format!("cannot read audio file {path}: {error}")),
        }
    })
}

fn basename(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .to_owned()
}

fn optional_string(args: &Value, key: &str) -> Result<Option<String>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(ToolError::Failed(format!("{key} must be a string"))),
    }
}

struct AudioInput {
    path: Option<String>,
    audio_base64: Option<String>,
    filename: Option<String>,
}

async fn read_audio_input(
    input: AudioInput,
    reader: &ReadAudioFn,
) -> Result<(Vec<u8>, String), ToolError> {
    let path = input.path.as_deref().unwrap_or("").trim();
    let inline = input.audio_base64.as_deref().unwrap_or("").trim();
    if !path.is_empty() && !inline.is_empty() {
        return Err(ToolError::Failed(
            "pass either path or audioBase64, not both".to_owned(),
        ));
    }
    let provided_name = input.filename.as_deref().unwrap_or("").trim().to_owned();
    if path.is_empty() {
        if inline.is_empty() {
            return Err(ToolError::Failed(
                "missing audio: pass path or audioBase64".to_owned(),
            ));
        }
        return Ok((
            lenient_base64_decode(inline),
            if provided_name.is_empty() {
                "audio.wav".to_owned()
            } else {
                provided_name
            },
        ));
    }
    let audio = reader(path.to_owned()).await.map_err(|error| {
        if error.starts_with("audio file not found") || error.starts_with("cannot read audio file")
        {
            ToolError::Failed(error)
        } else if error.contains("ENOENT") || error.contains("not found") {
            ToolError::Failed(format!("audio file not found: {path}"))
        } else {
            ToolError::Failed(format!("cannot read audio file {path}: {error}"))
        }
    })?;
    let filename = if !provided_name.is_empty() {
        provided_name
    } else {
        let base = basename(path);
        if base.is_empty() {
            "audio.wav".to_owned()
        } else {
            base
        }
    };
    Ok((audio, filename))
}

impl Tool for TranscribeTool {
    fn name(&self) -> &str {
        "transcribe"
    }

    fn description(&self) -> String {
        DESCRIPTION.to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "minLength": 1,
                    "description": "Path to the audio file on disk (wav/ogg/mp3 decoded locally; m4a/aac need a remote provider); prefer this over audioBase64"
                },
                "audioBase64": {
                    "type": "string",
                    "minLength": 1,
                    "description": "Audio encoded in base64 (wav/ogg/mp3; m4a/aac need a remote provider)"
                },
                "filename": {
                    "type": "string",
                    "description": "File name for the provider; defaults to the path's name"
                },
                "language": {
                    "type": "string",
                    "description": "Optional ISO-639-1 code, e.g. 'en' or 'es'"
                }
            }
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let input = AudioInput {
                path: optional_string(&args, "path")?,
                audio_base64: optional_string(&args, "audioBase64")?,
                filename: optional_string(&args, "filename")?,
            };
            let requested_language = optional_string(&args, "language")?;
            let reader = self
                .deps
                .read_audio
                .clone()
                .unwrap_or_else(|| Arc::new(default_read_audio));
            let (audio, filename) = read_audio_input(input, &reader).await?;
            let live = self.deps.settings.as_ref().map(|getter| getter());
            let live_language = live
                .as_ref()
                .and_then(|settings| settings.language.as_deref())
                .map(str::trim)
                .unwrap_or("")
                .to_owned();
            let live_model = live
                .as_ref()
                .and_then(|settings| settings.model.as_deref())
                .map(str::trim)
                .unwrap_or("")
                .to_owned();
            let live_key = live
                .as_ref()
                .and_then(|settings| settings.api_key.as_deref())
                .map(str::trim)
                .unwrap_or("")
                .to_owned();
            let live_base_url = live
                .as_ref()
                .and_then(|settings| settings.base_url.as_deref())
                .map(str::trim)
                .unwrap_or("")
                .to_owned();
            let language = requested_language.or_else(|| {
                if !live_language.is_empty() {
                    Some(live_language)
                } else {
                    stt_language(self.deps.env.as_ref())
                }
            });
            let opts = TranscribeOpts {
                filename: Some(filename),
                language,
                likely_language: live
                    .as_ref()
                    .and_then(|settings| settings.likely_language.clone()),
                api_key: if !live_key.is_empty() {
                    Some(live_key)
                } else {
                    self.deps.api_key.clone()
                },
                env: self.deps.env.clone(),
                model: if !live_model.is_empty() {
                    Some(live_model)
                } else {
                    self.deps.model.clone()
                },
                base_url: if !live_base_url.is_empty() {
                    Some(live_base_url)
                } else {
                    self.deps.base_url.clone()
                },
                http: self.deps.http.clone(),
                provider: live
                    .as_ref()
                    .and_then(|settings| settings.provider)
                    .or(self.deps.provider),
                fallback: None,
                load_asr: self.deps.load_asr.clone(),
                decoders: self.deps.decoders.clone(),
                signal: None,
            };
            let result = transcribe_audio(&audio, &opts)
                .await
                .map_err(ToolError::Failed)?;
            let content = serde_json::to_string(&result).map_err(|error| {
                ToolError::Failed(format!(
                    "could not serialize the transcription result: {error}"
                ))
            })?;
            Ok(ToolOutput::text(content))
        })
    }
}
