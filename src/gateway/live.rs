//! Lazily created per-installation services used by the voice, dictation, memory and setup
//! routes. They are keyed by the state directory so the frozen gateway state stays unchanged.
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use crate::app::settings::{read_stt_choice, read_voice_choice};
use crate::config::{VoiceFormat, VoiceProvider, load_config};
use crate::memory::search::MemoryProvisioner;
use crate::voice::asr_local::{DEFAULT_STT_MODEL, resolve_local_stt_model};
use crate::voice::dictation::{DictationDeps, DictationHandlers, create_dictation_handlers};
use crate::voice::provisioning::{
    StartOptions, VoicePrepareOptions, VoiceProvisioner, VoiceProvisionerDeps,
};
use crate::voice::settings::{DEFAULT_OPENAI_VOICE, OpenAiVoiceSettings};
use crate::voice::speak_types::VoiceSettings;
use crate::voice::transcribe_core::{SttProvider, TranscribeRuntimeSettings};
use crate::voice::voice_api::{VoiceHandlers, VoiceHandlersDeps};

pub struct LiveServices {
    pub voice: Arc<VoiceProvisioner>,
    pub memory: Arc<MemoryProvisioner>,
    pub voice_handlers: Arc<VoiceHandlers>,
    pub dictation: Arc<DictationHandlers>,
}

static SERVICES: OnceLock<Mutex<HashMap<PathBuf, Arc<LiveServices>>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<PathBuf, Arc<LiveServices>>> {
    SERVICES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key_for(data_dir: &Path) -> PathBuf {
    std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf())
}

fn news_voice_settings(data_dir: &Path, cwd: &Path) -> VoiceSettings {
    let config = load_config(cwd).unwrap_or_default();
    let choice = read_voice_choice(data_dir);
    let mut providers: BTreeMap<String, VoiceProvider> = config.voice.providers.clone();
    if let Some(extra) = choice.providers {
        for (name, engine) in extra {
            let format = if engine.format == "mp3" {
                VoiceFormat::Mp3
            } else {
                VoiceFormat::Wav
            };
            providers.insert(
                name,
                VoiceProvider {
                    command: engine.command,
                    args: engine.args,
                    format,
                },
            );
        }
    }
    let openai = match choice.openai {
        Some(remote) => OpenAiVoiceSettings {
            base_url: remote.base_url.unwrap_or_default(),
            api_key: remote.api_key.unwrap_or_default(),
            model: remote.model.unwrap_or_default(),
            voice: remote
                .voice
                .map(|voice| voice.trim().to_owned())
                .filter(|voice| !voice.is_empty())
                .unwrap_or_else(|| DEFAULT_OPENAI_VOICE.to_owned()),
            format: match remote.format.as_deref() {
                Some("wav") => VoiceFormat::Wav,
                _ => VoiceFormat::Mp3,
            },
        },
        None => OpenAiVoiceSettings::default(),
    };
    let provider = choice
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            if value == "supertonic" {
                "phonon".to_owned()
            } else {
                value.to_owned()
            }
        })
        .unwrap_or_else(|| config.voice.provider.clone());
    VoiceSettings {
        provider,
        voice: choice
            .voice
            .unwrap_or_else(|| config.voice.voice.trim().to_owned()),
        language: choice
            .language
            .unwrap_or_else(|| config.voice.language.clone()),
        speed: choice.speed.unwrap_or(config.voice.speed),
        providers,
        openai,
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn current_stt_settings(data_dir: &Path) -> TranscribeRuntimeSettings {
    let choice = read_stt_choice(data_dir);
    let provider = choice
        .provider
        .as_deref()
        .and_then(SttProvider::parse)
        .or_else(|| {
            std::env::var("KOU_STT_PROVIDER")
                .ok()
                .and_then(|raw| SttProvider::parse(&raw))
        })
        .unwrap_or(SttProvider::Local);
    let language = non_empty(choice.language).or_else(|| {
        std::env::var("STT_LANGUAGE")
            .ok()
            .and_then(|raw| non_empty(Some(raw)))
    });
    TranscribeRuntimeSettings {
        provider: Some(provider),
        language,
        likely_language: None,
        model: non_empty(choice.model),
        base_url: non_empty(choice.base_url),
        api_key: non_empty(choice.api_key),
    }
}

const DICTATION_HOLD: std::time::Duration = std::time::Duration::from_secs(90);

/// Keeps the transcription model loaded while someone dictates, and a while after each start.
#[derive(Default)]
struct DictationHold {
    state: Mutex<(u64, Option<Box<dyn Fn() + Send + Sync>>)>,
}

impl DictationHold {
    fn keep(self: &Arc<Self>, model: &str) {
        let started = {
            let mut state = self.lock();
            state.0 += 1;
            if state.1.is_none() {
                state.1 = Some(Box::new(crate::voice::asr_local::hold_asr(model)));
            }
            state.0
        };
        let hold = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(DICTATION_HOLD).await;
            if hold.lock().0 == started {
                hold.release();
            }
        });
    }

    fn release(&self) {
        if let Some(release) = self.lock().1.take() {
            release();
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, (u64, Option<Box<dyn Fn() + Send + Sync>>)> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl LiveServices {
    pub fn new(data_dir: PathBuf, cwd: PathBuf) -> Self {
        let voice_settings_data = (data_dir.clone(), cwd.clone());
        let voice_settings =
            Arc::new(move || news_voice_settings(&voice_settings_data.0, &voice_settings_data.1));
        let stt_data = data_dir.clone();
        let stt_settings = Arc::new(move || current_stt_settings(&stt_data));
        let tts_target = {
            let stt_data = data_dir.clone();
            let cwd = cwd.clone();
            Arc::new(move || {
                let settings = news_voice_settings(&stt_data, &cwd);
                crate::voice::phonon_runtime::PhononTarget {
                    language: settings.language,
                    voice: settings.voice,
                }
            })
        };
        let voice = Arc::new(VoiceProvisioner::new(
            data_dir.clone(),
            VoiceProvisionerDeps {
                tts_target: Some(tts_target),
                ..VoiceProvisionerDeps::default()
            },
        ));
        let models_voice = voice.clone();
        let prepare_voice = voice.clone();
        let voice_handlers = Arc::new(VoiceHandlers::new(VoiceHandlersDeps {
            data_dir: data_dir.clone(),
            voice_settings: voice_settings.clone(),
            stt_settings: stt_settings.clone(),
            models: Arc::new(move || models_voice.snapshot()),
            prepare: Some(Arc::new(move |opts: VoicePrepareOptions| {
                prepare_voice.prepare(opts)
            })),
            run_speak: None,
            run_transcribe: None,
        }));
        let memory = Arc::new(MemoryProvisioner::with_defaults(data_dir.clone()));
        let prepare_dictation = voice.clone();
        let stt_for_dictation = stt_settings.clone();
        let mut dictation_deps = DictationDeps::new(stt_settings);
        let hold = Arc::new(DictationHold::default());
        let holding = hold.clone();
        dictation_deps.on_release = Some(Arc::new(move || hold.release()));
        dictation_deps.on_prepare = Some(Arc::new(move || {
            let model = (stt_for_dictation)()
                .model
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| crate::voice::asr_local::DEFAULT_STT_MODEL.to_owned());
            holding.keep(&model);
            let _ = prepare_dictation.prepare(VoicePrepareOptions {
                stt_model: Some(model),
                tts: Some(false),
            });
        }));
        let dictation = Arc::new(create_dictation_handlers(dictation_deps));
        LiveServices {
            voice,
            memory,
            voice_handlers,
            dictation,
        }
    }
}

/// Returns the shared services of an installation, creating them on first use.
pub fn services_for(data_dir: &Path, cwd: &Path) -> Arc<LiveServices> {
    let key = key_for(data_dir);
    let mut guard = registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .entry(key)
        .or_insert_with(|| Arc::new(LiveServices::new(data_dir.to_path_buf(), cwd.to_path_buf())))
        .clone()
}

pub fn services_for_state(state: &super::router::GatewayState) -> Option<Arc<LiveServices>> {
    let data_dir = state.data_dir.as_deref()?;
    let cwd = state.cwd.as_deref().unwrap_or(data_dir);
    Some(services_for(data_dir, cwd))
}

/// Installs services for an installation, for hosts and tests that build their own provisioners.
pub fn install_services(data_dir: &Path, services: Arc<LiveServices>) {
    let key = key_for(data_dir);
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key, services);
}

/// Removes cached services; tests that reuse a directory start clean.
pub fn forget_services(data_dir: &Path) {
    let key = key_for(data_dir);
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&key);
}

/// Starts background provisioning of the local memory models selected by the current config.
pub fn provision_memory_models(data_dir: &Path, cwd: &Path, config: &crate::config::Config) {
    let choice = crate::app::settings::read_search_choice(data_dir);
    let (embedder, reranker) = crate::app::app_memory::local_memory_models(config, &choice);
    if embedder.is_none() && reranker.is_none() {
        return;
    }
    let services = services_for(data_dir, cwd);
    services
        .memory
        .start(embedder.as_deref(), reranker.as_deref());
}

/// Starts background provisioning of the local voice models selected by the current config.
pub fn provision_voice_models(data_dir: &Path, cwd: &Path) {
    let settings = current_stt_settings(data_dir);
    let model = match settings.provider.unwrap_or(SttProvider::Local) {
        SttProvider::Local => resolve_local_stt_model(settings.model.as_deref()),
        SttProvider::Openai | SttProvider::Auto => DEFAULT_STT_MODEL.to_owned(),
    };
    let services = services_for(data_dir, cwd);
    services.voice.start(StartOptions {
        stt_model: Some(model),
        tts: Some(true),
    });
}
