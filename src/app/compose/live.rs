//! Live runtime settings: reads the persisted settings files, applies validated patches and
//! exposes revisions so the runtime can invalidate derived state when something changes.
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use tokio::task::JoinHandle;

use crate::app::app_memory::memory_settings_snapshot;
use crate::app::app_state::{AppState, create_app_state};
use crate::app::app_voice::{spoken_language_prefix, stt_runtime_provider, voice_runtime_settings};
use crate::app::settings::{
    MemoryChoice, SettingsDeps, SettingsSnapshot, SttChoice, TuningChoice, VoiceChoice,
    VoiceRuntimeSettings, apply_settings, idle_memory_models, idle_voice_models,
    read_search_choice, read_settings, read_stt_choice, read_telemetry_state, read_tuning_choice,
    read_voice_choice, write_search_choice, write_stt_choice, write_tuning_choice,
    write_voice_choice,
};
use crate::config::{Config, VoiceFormat, VoiceProvider};
use crate::telemetry::TelemetryService;
use crate::voice::settings::OpenAiVoiceSettings;
use crate::voice::speak_types::VoiceSettings;
use crate::voice::transcribe_types::{SttProvider, TranscribeRuntimeSettings};

/// Snapshot shared by the runtime: compaction threshold and persisted choices.
pub struct RuntimeSettings {
    config: Config,
    data_dir: PathBuf,
    state: RwLock<AppState>,
    threshold_bits: AtomicU64,
    generation: AtomicU64,
    memory_generation: AtomicU64,
    telemetry_enabled: AtomicBool,
    reload_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl RuntimeSettings {
    pub fn new(config: &Config, data_dir: &Path) -> Self {
        let state = create_app_state(config, data_dir);
        let telemetry_enabled = read_telemetry_state(data_dir).enabled;
        RuntimeSettings {
            config: config.clone(),
            data_dir: data_dir.to_path_buf(),
            threshold_bits: AtomicU64::new(state.compaction_threshold.to_bits()),
            state: RwLock::new(state),
            generation: AtomicU64::new(0),
            memory_generation: AtomicU64::new(0),
            telemetry_enabled: AtomicBool::new(telemetry_enabled),
            reload_hook: Mutex::new(None),
        }
    }

    pub fn set_reload_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut slot) = self.reload_hook.lock() {
            *slot = Some(hook);
        }
    }

    pub fn notify_changed(&self) {
        let hook = self.reload_hook.lock().ok().and_then(|slot| slot.clone());
        if let Some(hook) = hook {
            hook();
        }
    }

    pub fn state(&self) -> AppState {
        self.state
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_else(|poisoned| poisoned.into_inner().clone())
    }

    pub fn compaction_threshold(&self) -> f64 {
        f64::from_bits(self.threshold_bits.load(Ordering::SeqCst))
    }

    /// Bumped whenever any persisted choice changes.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// Bumped when the search choices change; derived embedders/rerankers must rebuild.
    pub fn memory_generation(&self) -> u64 {
        self.memory_generation.load(Ordering::SeqCst)
    }

    pub fn telemetry_enabled(&self) -> bool {
        self.telemetry_enabled.load(Ordering::SeqCst)
    }

    fn store_state(&self, next: AppState) -> (bool, bool) {
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if *guard == next {
            return (false, false);
        }
        let memory_changed = guard.search_choice != next.search_choice;
        let threshold = next.compaction_threshold;
        *guard = next;
        self.threshold_bits
            .store(threshold.to_bits(), Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        if memory_changed {
            self.memory_generation.fetch_add(1, Ordering::SeqCst);
        }
        (true, memory_changed)
    }

    /// Re-reads the persisted files and updates the visible snapshot.
    pub fn refresh(&self) -> bool {
        let next = create_app_state(&self.config, &self.data_dir);
        let (changed, _) = self.store_state(next);
        changed
    }

    pub fn sync_telemetry(&self, telemetry: &TelemetryService) -> bool {
        let enabled = read_telemetry_state(&self.data_dir).enabled;
        let changed = self.telemetry_enabled.swap(enabled, Ordering::SeqCst) != enabled;
        if changed {
            telemetry.set_enabled(enabled);
            self.generation.fetch_add(1, Ordering::SeqCst);
        }
        changed
    }

    fn reload_voice(&self) {
        let next_choice = read_voice_choice(&self.data_dir);
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.voice_choice = next_choice;
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    fn reload_stt(&self) {
        let next_choice = read_stt_choice(&self.data_dir);
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.stt_choice = next_choice;
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    fn reload_search(&self) {
        let next_choice = read_search_choice(&self.data_dir);
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.search_choice = next_choice;
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.memory_generation.fetch_add(1, Ordering::SeqCst);
    }

    fn set_threshold(&self, value: f64) {
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.compaction_threshold = value;
        self.threshold_bits.store(value.to_bits(), Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    fn set_telemetry(&self, enabled: bool) {
        self.telemetry_enabled.store(enabled, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    pub fn voice_runtime(&self) -> VoiceRuntimeSettings {
        voice_runtime_settings(&self.config, &self.state())
    }

    pub fn memory_choice(&self) -> MemoryChoice {
        memory_settings_snapshot(&self.config, &self.state())
    }

    /// Settings dependencies wired to the persisted files and this live snapshot.
    pub fn settings_deps(self: &Arc<Self>, telemetry: Arc<TelemetryService>) -> SettingsDeps {
        let voice_self = self.clone();
        let stt_self = self.clone();
        let memory_self = self.clone();
        let threshold_self = self.clone();
        let telemetry_self = self.clone();
        let set_voice_self = self.clone();
        let set_stt_self = self.clone();
        let set_memory_self = self.clone();
        let set_threshold_self = self.clone();
        let set_telemetry_self = self.clone();
        SettingsDeps {
            voice: Arc::new(move || voice_self.voice_runtime()),
            stt: Arc::new(move || stt_self.state().stt_choice),
            memory: Some(Arc::new(move || memory_self.memory_choice())),
            voice_models: Some(Arc::new(idle_voice_models)),
            memory_models: Some(Arc::new(idle_memory_models)),
            env: Arc::new(|name| std::env::var(name).ok()),
            compaction_threshold: Arc::new(move || threshold_self.compaction_threshold()),
            set_voice: Arc::new(move |patch: VoiceChoice| {
                write_voice_choice(&set_voice_self.data_dir, &patch);
                set_voice_self.reload_voice();
            }),
            set_stt: Arc::new(move |patch: SttChoice| {
                write_stt_choice(&set_stt_self.data_dir, &patch);
                set_stt_self.reload_stt();
            }),
            set_memory: Some(Arc::new(move |patch| {
                write_search_choice(&set_memory_self.data_dir, &patch);
                set_memory_self.reload_search();
            })),
            set_compaction_threshold: Arc::new(move |value: f64| {
                write_tuning_choice(
                    &set_threshold_self.data_dir,
                    &TuningChoice {
                        compaction_threshold: Some(value),
                        context_window: None,
                    },
                );
                set_threshold_self.set_threshold(value);
            }),
            telemetry: Some(Arc::new(move || telemetry_self.telemetry_enabled())),
            set_telemetry: Some(Arc::new(move |enabled: bool| {
                let mut state =
                    crate::telemetry::read_telemetry_state(&set_telemetry_self.data_dir);
                state.enabled = enabled;
                crate::telemetry::write_telemetry_state(&set_telemetry_self.data_dir, &state).ok();
                telemetry.set_enabled(enabled);
                set_telemetry_self.set_telemetry(enabled);
            })),
        }
    }

    /// Validates and applies one patch, persisting it and updating the live snapshot.
    pub fn apply_patch(
        self: &Arc<Self>,
        patch: &serde_json::Value,
        telemetry: Arc<TelemetryService>,
    ) -> Result<SettingsSnapshot, String> {
        let deps = self.settings_deps(telemetry);
        let snapshot = apply_settings(patch, &deps)?;
        self.refresh();
        self.notify_changed();
        Ok(snapshot)
    }

    pub fn snapshot(self: &Arc<Self>, telemetry: Arc<TelemetryService>) -> SettingsSnapshot {
        read_settings(&self.settings_deps(telemetry))
    }

    pub fn voice_settings(&self) -> VoiceSettings {
        let runtime = self.voice_runtime();
        let providers = runtime
            .providers
            .into_iter()
            .map(|(name, engine)| {
                (
                    name,
                    VoiceProvider {
                        command: engine.command,
                        args: engine.args,
                        format: if engine.format == "mp3" {
                            VoiceFormat::Mp3
                        } else {
                            VoiceFormat::Wav
                        },
                    },
                )
            })
            .collect();
        VoiceSettings {
            provider: runtime.provider,
            voice: runtime.voice,
            language: runtime.language,
            speed: runtime.speed,
            providers,
            openai: OpenAiVoiceSettings {
                base_url: runtime.openai.base_url,
                api_key: runtime.openai.api_key,
                model: runtime.openai.model,
                voice: runtime.openai.voice,
                format: if runtime.openai.format == "wav" {
                    VoiceFormat::Wav
                } else {
                    VoiceFormat::Mp3
                },
            },
        }
    }

    pub fn transcribe_settings(&self) -> TranscribeRuntimeSettings {
        let state = self.state();
        let provider_name = stt_runtime_provider(&self.config, &state);
        let provider = SttProvider::parse(&provider_name);
        let likely_language = spoken_language_prefix(&self.config, &state);
        let choice = state.stt_choice;
        TranscribeRuntimeSettings {
            provider,
            language: choice
                .language
                .clone()
                .filter(|value| !value.trim().is_empty()),
            likely_language,
            model: choice.model.filter(|value| !value.trim().is_empty()),
            base_url: choice.base_url.filter(|value| !value.trim().is_empty()),
            api_key: choice.api_key.filter(|value| !value.trim().is_empty()),
        }
    }
}

/// Background watcher that picks up settings written by the gateway routes or the CLI.
pub struct SettingsWatch {
    stop: Arc<AtomicBool>,
    handle: JoinHandle<()>,
}

impl SettingsWatch {
    pub fn new(settings: Arc<RuntimeSettings>, telemetry: Arc<TelemetryService>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(500));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if flag.load(Ordering::SeqCst) {
                    break;
                }
                if settings.refresh() {
                    settings.notify_changed();
                }
                settings.sync_telemetry(&telemetry);
            }
        });
        SettingsWatch { stop, handle }
    }

    pub async fn shutdown(self) {
        self.stop.store(true, Ordering::SeqCst);
        self.handle.abort();
        let _ = self.handle.await;
    }
}

/// Reads the compaction threshold persisted by the settings store, for callers without a runtime.
pub fn live_compaction_threshold(config: &Config, data_dir: &std::path::Path) -> f64 {
    read_tuning_choice(data_dir)
        .compaction_threshold
        .unwrap_or(config.compaction_threshold)
}
