//! Settings snapshot and the live read path; keys never travel, only whether they exist.
use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::store::{SttChoice, VoiceChoice, VoiceEngineChoice};
use super::validate::{STT_PROVIDERS, stt_provider_from_env};

pub const DEFAULT_STT_MODEL: &str = "cohere-transcribe-2.0-nano";
pub const DEFAULT_EMBEDDING_MODEL: &str = "onnx-community/Qwen3-Embedding-0.6B-ONNX";
pub const DEFAULT_RERANKER_MODEL: &str = "onnx-community/Qwen3-Reranker-0.6B-ONNX";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DownloadStatus {
    pub state: String,
    pub progress: Option<f64>,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceModelsStatus {
    pub stt: DownloadStatus,
    pub tts: DownloadStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MemoryModelsStatus {
    pub embedder: DownloadStatus,
    pub reranker: DownloadStatus,
}

fn status(model: &str) -> DownloadStatus {
    DownloadStatus {
        state: "idle".to_owned(),
        progress: None,
        model: model.to_owned(),
    }
}

pub fn idle_voice_models() -> VoiceModelsStatus {
    VoiceModelsStatus {
        stt: status(DEFAULT_STT_MODEL),
        tts: status("phonon"),
    }
}

pub fn idle_memory_models() -> MemoryModelsStatus {
    MemoryModelsStatus {
        embedder: status(DEFAULT_EMBEDDING_MODEL),
        reranker: status(DEFAULT_RERANKER_MODEL),
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceOpenAiRuntime {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub voice: String,
    pub format: String,
}

impl Default for VoiceOpenAiRuntime {
    fn default() -> Self {
        VoiceOpenAiRuntime {
            base_url: String::new(),
            api_key: String::new(),
            model: String::new(),
            voice: "alloy".to_owned(),
            format: "mp3".to_owned(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct VoiceRuntimeSettings {
    pub provider: String,
    pub voice: String,
    pub language: String,
    pub speed: f64,
    pub providers: BTreeMap<String, VoiceEngineChoice>,
    pub openai: VoiceOpenAiRuntime,
}

impl Default for VoiceRuntimeSettings {
    fn default() -> Self {
        VoiceRuntimeSettings {
            provider: "phonon".to_owned(),
            voice: String::new(),
            language: "en".to_owned(),
            speed: 1.0,
            providers: BTreeMap::new(),
            openai: VoiceOpenAiRuntime::default(),
        }
    }
}

impl VoiceRuntimeSettings {
    pub fn from_choice(choice: &VoiceChoice, base: VoiceRuntimeSettings) -> VoiceRuntimeSettings {
        let mut providers = base.providers;
        if let Some(extra) = &choice.providers {
            providers.extend(extra.clone());
        }
        let openai = choice
            .openai
            .as_ref()
            .map(|remote| VoiceOpenAiRuntime {
                base_url: remote.base_url.clone().unwrap_or_default(),
                api_key: remote.api_key.clone().unwrap_or_default(),
                model: remote.model.clone().unwrap_or_default(),
                voice: remote.voice.clone().unwrap_or_else(|| "alloy".to_owned()),
                format: remote.format.clone().unwrap_or_else(|| "mp3".to_owned()),
            })
            .unwrap_or(base.openai);
        VoiceRuntimeSettings {
            provider: choice.provider.clone().unwrap_or(base.provider),
            voice: choice.voice.clone().unwrap_or(base.voice),
            language: choice.language.clone().unwrap_or(base.language),
            speed: choice.speed.unwrap_or(base.speed),
            providers,
            openai,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MemoryEmbedderSnapshot {
    pub provider: String,
    #[serde(rename = "baseUrl")]
    pub base_url: String,
    pub model: String,
    #[serde(rename = "hasKey")]
    pub has_key: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MemoryRerankerSnapshot {
    pub provider: String,
    #[serde(rename = "baseUrl")]
    pub base_url: String,
    pub model: String,
    #[serde(rename = "hasKey")]
    pub has_key: bool,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct MemoryChoice {
    pub embedder: MemoryEmbedderSnapshot,
    pub reranker: MemoryRerankerSnapshot,
}

pub fn default_memory() -> MemoryChoice {
    MemoryChoice {
        embedder: MemoryEmbedderSnapshot {
            provider: "local".to_owned(),
            ..MemoryEmbedderSnapshot::default()
        },
        reranker: MemoryRerankerSnapshot {
            provider: "local".to_owned(),
            ..MemoryRerankerSnapshot::default()
        },
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceOpenAiSnapshot {
    pub base_url: String,
    pub model: String,
    pub voice: String,
    pub format: String,
    pub has_key: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceSnapshot {
    pub provider: String,
    pub voice: String,
    pub language: String,
    pub speed: f64,
    pub engines: Vec<String>,
    pub openai: VoiceOpenAiSnapshot,
    pub models: VoiceModelsStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SttSnapshot {
    pub provider: String,
    pub language: String,
    pub model: String,
    pub base_url: String,
    pub has_key: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MemorySnapshot {
    pub embedder: MemoryEmbedderSnapshot,
    pub reranker: MemoryRerankerSnapshot,
    pub models: MemoryModelsStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySnapshot {
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSnapshot {
    pub voice: VoiceSnapshot,
    pub stt: SttSnapshot,
    pub memory: MemorySnapshot,
    pub compaction_threshold: f64,
    pub telemetry: TelemetrySnapshot,
}

pub type EnvFn = Arc<dyn Fn(&str) -> Option<String>>;

/// Live settings dependencies, injected by the app and replaceable in tests.
#[derive(Clone)]
pub struct SettingsDeps {
    pub voice: Arc<dyn Fn() -> VoiceRuntimeSettings>,
    pub stt: Arc<dyn Fn() -> SttChoice>,
    pub memory: Option<Arc<dyn Fn() -> MemoryChoice>>,
    pub voice_models: Option<Arc<dyn Fn() -> VoiceModelsStatus>>,
    pub memory_models: Option<Arc<dyn Fn() -> MemoryModelsStatus>>,
    pub env: EnvFn,
    pub compaction_threshold: Arc<dyn Fn() -> f64>,
    pub set_voice: Arc<dyn Fn(VoiceChoice)>,
    pub set_stt: Arc<dyn Fn(SttChoice)>,
    pub set_memory: Option<Arc<dyn Fn(super::store::SearchChoice)>>,
    pub set_compaction_threshold: Arc<dyn Fn(f64)>,
    pub telemetry: Option<Arc<dyn Fn() -> bool>>,
    pub set_telemetry: Option<Arc<dyn Fn(bool)>>,
}

fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

impl Default for SettingsDeps {
    fn default() -> Self {
        SettingsDeps {
            voice: Arc::new(VoiceRuntimeSettings::default),
            stt: Arc::new(SttChoice::default),
            memory: None,
            voice_models: None,
            memory_models: None,
            env: Arc::new(process_env),
            compaction_threshold: Arc::new(|| 0.8),
            set_voice: Arc::new(|_| {}),
            set_stt: Arc::new(|_| {}),
            set_memory: None,
            set_compaction_threshold: Arc::new(|_| {}),
            telemetry: None,
            set_telemetry: None,
        }
    }
}

pub fn read_settings(deps: &SettingsDeps) -> SettingsSnapshot {
    let env = &deps.env;
    let voice = (deps.voice)();
    let stt_choice = (deps.stt)();
    let memory = deps
        .memory
        .as_ref()
        .map(|read| read())
        .unwrap_or_else(default_memory);
    let mut engines = vec!["phonon".to_owned(), "openai".to_owned()];
    for name in voice.providers.keys() {
        if name != "phonon" && name != "openai" && !engines.contains(name) {
            engines.push(name.clone());
        }
    }
    let language = match &stt_choice.language {
        Some(language) => language.clone(),
        None => env("STT_LANGUAGE").unwrap_or_default().trim().to_owned(),
    };
    let stt_provider = match &stt_choice.provider {
        None => stt_provider_from_env(|name| env(name)),
        Some(provider) if STT_PROVIDERS.contains(&provider.as_str()) => provider.clone(),
        Some(_) => "local".to_owned(),
    };
    let api_key = stt_choice.api_key.clone().unwrap_or_default();
    let openai = &voice.openai;
    let voice_trimmed = openai.voice.trim();
    SettingsSnapshot {
        voice: VoiceSnapshot {
            provider: voice.provider.clone(),
            voice: voice.voice.clone(),
            language: voice.language.clone(),
            speed: voice.speed,
            engines,
            openai: VoiceOpenAiSnapshot {
                base_url: openai.base_url.trim().to_owned(),
                model: openai.model.trim().to_owned(),
                voice: if voice_trimmed.is_empty() {
                    "alloy".to_owned()
                } else {
                    voice_trimmed.to_owned()
                },
                format: if openai.format == "wav" {
                    "wav".to_owned()
                } else {
                    "mp3".to_owned()
                },
                has_key: !openai.api_key.trim().is_empty(),
            },
            models: deps
                .voice_models
                .as_ref()
                .map(|read| read())
                .unwrap_or_else(idle_voice_models),
        },
        stt: SttSnapshot {
            provider: stt_provider,
            language,
            model: stt_choice.model.clone().unwrap_or_default(),
            base_url: stt_choice
                .base_url
                .clone()
                .unwrap_or_default()
                .trim()
                .to_owned(),
            has_key: !api_key.trim().is_empty(),
        },
        memory: MemorySnapshot {
            embedder: MemoryEmbedderSnapshot {
                provider: memory.embedder.provider.clone(),
                base_url: memory.embedder.base_url.trim().to_owned(),
                model: memory.embedder.model.trim().to_owned(),
                has_key: memory.embedder.has_key,
            },
            reranker: MemoryRerankerSnapshot {
                provider: memory.reranker.provider.clone(),
                base_url: memory.reranker.base_url.trim().to_owned(),
                model: memory.reranker.model.trim().to_owned(),
                has_key: memory.reranker.has_key,
            },
            models: deps
                .memory_models
                .as_ref()
                .map(|read| read())
                .unwrap_or_else(idle_memory_models),
        },
        compaction_threshold: (deps.compaction_threshold)(),
        telemetry: TelemetrySnapshot {
            enabled: deps.telemetry.as_ref().map(|read| read()).unwrap_or(true),
        },
    }
}
