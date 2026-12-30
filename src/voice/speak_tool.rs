use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use crate::tools::registry::{Tool, ToolError, ToolOutput};
use crate::voice::http::VoiceHttp;
use crate::voice::phonon_runtime::PhononRunner;
use crate::voice::speak_engines::VoiceRuntimeDeps;
use crate::voice::speak_synth::{SpeakInput, synthesize};
use crate::voice::speak_types::VoiceSettings;

const DESCRIPTION: &str = "Synthesizes text to speech into an audio file (engine: {provider}; wav or the provider's format in <dataDir>/voice) and returns its path. It sends nothing: the audio reaches the person only when you pass that path in the media list of a send_message bubble, which can also carry one or two short lines of text. Never put MEDIA: inside a bubble's text, because it is not attached and the audio never arrives. `text` is read aloud, not displayed: the voice pronounces the characters it is given and never interprets them. Write what should be heard — no markdown, emoji, links or code fences, and numbers, acronyms, symbols, decimals and units spelled the way they are said (locale included: `1,13` and `5.000` in Spanish, `one point one three` in English). Aim for 15 to 30 seconds (about 200 to 450 characters) and a minute at most (about 900 characters).";

pub enum SettingsSource {
    Static(VoiceSettings),
    Dynamic(Arc<dyn Fn() -> VoiceSettings + Send + Sync>),
}

pub struct SpeakToolDeps {
    pub data_dir: PathBuf,
    pub settings: Option<SettingsSource>,
    pub phonon: Option<PhononRunner>,
    pub http: Option<Arc<dyn VoiceHttp>>,
    pub command_timeout_ms: Option<u64>,
}

impl SpeakToolDeps {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            settings: None,
            phonon: None,
            http: None,
            command_timeout_ms: None,
        }
    }
}

pub struct SpeakTool {
    data_dir: PathBuf,
    settings: SettingsSource,
    runtime: VoiceRuntimeDeps,
    engines: String,
    initial_provider: String,
}

impl SpeakTool {
    pub fn new(deps: SpeakToolDeps) -> Result<Self, String> {
        let raw = deps.data_dir.to_string_lossy();
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("createSpeakTool requires dataDir".to_owned());
        }
        let settings = deps
            .settings
            .unwrap_or_else(|| SettingsSource::Static(VoiceSettings::default()));
        let current = match &settings {
            SettingsSource::Static(value) => value.clone(),
            SettingsSource::Dynamic(getter) => getter(),
        };
        let mut engines = vec!["phonon".to_owned(), "openai".to_owned()];
        engines.extend(current.providers.keys().cloned());
        let runtime = VoiceRuntimeDeps {
            phonon: deps.phonon,
            http: deps.http,
            command_timeout_ms: deps.command_timeout_ms,
        };
        let initial_provider = current.provider.clone();
        Ok(Self {
            data_dir: PathBuf::from(trimmed),
            settings,
            runtime,
            engines: engines.join(", "),
            initial_provider,
        })
    }

    fn current(&self) -> VoiceSettings {
        match &self.settings {
            SettingsSource::Static(value) => value.clone(),
            SettingsSource::Dynamic(getter) => getter(),
        }
    }
}

fn optional_string(args: &Value, key: &str) -> Result<Option<String>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(ToolError::Failed(format!("{key} must be a string"))),
    }
}

impl Tool for SpeakTool {
    fn name(&self) -> &str {
        "speak"
    }

    fn description(&self) -> String {
        DESCRIPTION.replace("{provider}", &self.initial_provider)
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "text": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 5000,
                    "description": "Text to synthesize (1-5000 chars). Aim for 15 to 30 seconds of speech, a minute at most"
                },
                "voice": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Local Phonon voice name, e.g. 'Noa' or 'Iker'"
                },
                "language": {
                    "type": "string",
                    "minLength": 2,
                    "maxLength": 10,
                    "description": "Language of the local voice, e.g. 'es'"
                },
                "provider": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 40,
                    "description": format!("Engine to use ({})", self.engines)
                }
            }
        })
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let text = optional_string(&args, "text")?;
            let input = SpeakInput {
                voice: optional_string(&args, "voice")?,
                language: optional_string(&args, "language")?,
                provider: optional_string(&args, "provider")?,
            };
            let Some(text) = text.filter(|value| !value.is_empty()) else {
                return Err(ToolError::Failed("speak requires 'text'".to_owned()));
            };
            let result = synthesize(
                &text,
                &input,
                &self.current(),
                &self.data_dir,
                &self.runtime,
            )
            .await
            .map_err(ToolError::Failed)?;
            let content = serde_json::to_string(&result).map_err(|error| {
                ToolError::Failed(format!("could not serialize the voice result: {error}"))
            })?;
            Ok(ToolOutput::text(content))
        })
    }
}
