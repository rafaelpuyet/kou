use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tokio::sync::watch;

use crate::voice::download_queue::download_in_order as enqueue_download;
pub use crate::voice::download_queue::{DownloadKind, download_in_order};
pub use crate::voice::provisioning_types::{
    EnsureSttOptions, EnsureTtsOptions, IsSttCachedFn, IsTtsCachedFn, LoadSttFn, LocalModelState,
    LocalModelStatus, StartOptions, TtsTargetFn, VoiceModelsStatus, VoicePrepareOptions,
    VoiceProvisionerDeps, WarmTtsFn,
};

use crate::voice::asr_local::{
    DEFAULT_STT_MODEL, ProgressCallback, resolve_local_stt_model, warm_asr,
};
use crate::voice::cohere_runtime::is_cohere_cached;
use crate::voice::cohere_transcribe::BoxFuture;
use crate::voice::phonon_runtime::{PhononTarget, phonon_assets_cached, warm_phonon};
use crate::voice::speak_types::DEFAULT_SPEECH_LANGUAGE;

const TTS_MODEL: &str = "phonon";
type LoadFuture = BoxFuture<'static, Result<(), String>>;

struct InnerState {
    statuses: BTreeMap<String, LocalModelStatus>,
    inflight: BTreeMap<String, watch::Receiver<bool>>,
    current_stt_model: String,
    tts_status: LocalModelStatus,
    tts_ready_key: String,
    tts_inflight: Option<watch::Receiver<bool>>,
    tts_inflight_key: String,
}

struct Inner {
    data_dir: PathBuf,
    deps: VoiceProvisionerDeps,
    state: Mutex<InnerState>,
}

fn lock_state(inner: &Inner) -> std::sync::MutexGuard<'_, InnerState> {
    inner
        .state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn shorten(message: String) -> String {
    message.chars().take(300).collect()
}

async fn wait_finished(mut receiver: watch::Receiver<bool>) {
    if *receiver.borrow() {
        return;
    }
    loop {
        if receiver.changed().await.is_err() || *receiver.borrow() {
            return;
        }
    }
}

fn target_key(target: &PhononTarget) -> String {
    format!(
        "{}|{}",
        target.language.trim().to_lowercase(),
        target.voice.trim().to_lowercase()
    )
}

impl Inner {
    fn current_tts_target(&self) -> PhononTarget {
        let source = self
            .deps
            .tts_target
            .as_ref()
            .map(|getter| getter())
            .unwrap_or(PhononTarget {
                language: String::new(),
                voice: String::new(),
            });
        let language = source.language.trim();
        PhononTarget {
            language: if language.is_empty() {
                DEFAULT_SPEECH_LANGUAGE.to_owned()
            } else {
                language.to_owned()
            },
            voice: source.voice.trim().to_owned(),
        }
    }

    fn stt_cached(&self, model: &str) -> bool {
        if let Some(check) = &self.deps.is_stt_cached {
            return check(model.to_owned());
        }
        is_cohere_cached(&self.data_dir, model)
    }

    fn tts_cached(&self, target: &PhononTarget) -> bool {
        if let Some(check) = &self.deps.is_tts_cached {
            return check(target.clone());
        }
        phonon_assets_cached(&self.data_dir, target)
    }

    fn run_load_stt(self: &Arc<Self>, model: String, progress: ProgressCallback) -> LoadFuture {
        if let Some(load) = &self.deps.load_stt {
            return load(model, progress);
        }
        if std::env::var_os("NODE_TEST_CONTEXT").is_some() {
            return Box::pin(async {
                Err("local model provisioning is disabled in tests".to_owned())
            });
        }
        Box::pin(async move { warm_asr(&model, None, Some(progress)).await })
    }

    fn run_warm_tts(self: &Arc<Self>, target: PhononTarget) -> LoadFuture {
        if let Some(load) = &self.deps.warm_tts {
            return load(target);
        }
        if std::env::var_os("NODE_TEST_CONTEXT").is_some() {
            return Box::pin(async {
                Err("local model provisioning is disabled in tests".to_owned())
            });
        }
        let data_dir = self.data_dir.clone();
        Box::pin(async move { warm_phonon(&data_dir, &target).await })
    }

    fn start_ensure_stt(
        self: &Arc<Self>,
        model: &str,
        select: bool,
        ordered: bool,
    ) -> Option<watch::Receiver<bool>> {
        let normalized = resolve_local_stt_model(Some(model));
        let mut state = lock_state(self);
        if select {
            state.current_stt_model = normalized.clone();
        }
        if let Some(receiver) = state.inflight.get(&normalized) {
            return Some(receiver.clone());
        }
        if state
            .statuses
            .get(&normalized)
            .is_some_and(|status| status.state == LocalModelState::Ready)
        {
            return None;
        }
        let (sender, receiver) = watch::channel(false);
        state.inflight.insert(normalized.clone(), receiver.clone());
        state.statuses.insert(
            normalized.clone(),
            LocalModelStatus::downloading(Some(0.0), &normalized, ordered),
        );
        drop(state);
        let inner = Arc::clone(self);
        let task_model = normalized;
        tokio::spawn(async move {
            let runner = Arc::clone(&inner);
            let model_for_load = task_model.clone();
            let load = move || -> LoadFuture {
                {
                    let mut state = lock_state(&runner);
                    state.statuses.insert(
                        model_for_load.clone(),
                        LocalModelStatus::downloading(Some(0.0), &model_for_load, false),
                    );
                }
                let progress_inner = Arc::clone(&runner);
                let progress_model = model_for_load.clone();
                let progress: ProgressCallback = Arc::new(move |value| {
                    let clamped = if value.is_finite() {
                        value.clamp(0.0, 1.0)
                    } else {
                        0.0
                    };
                    let mut state = lock_state(&progress_inner);
                    if let Some(current) = state.statuses.get(&progress_model)
                        && current.state == LocalModelState::Downloading
                    {
                        let mut updated = current.clone();
                        updated.progress = Some(clamped);
                        state.statuses.insert(progress_model.clone(), updated);
                    }
                });
                runner.run_load_stt(model_for_load.clone(), progress)
            };
            let result = if ordered {
                enqueue_download(DownloadKind::Stt, load).await
            } else {
                load().await
            };
            {
                let mut state = lock_state(&inner);
                let status = match result {
                    Ok(()) => LocalModelStatus::ready(Some(1.0), &task_model),
                    Err(error) => LocalModelStatus::error(&task_model, shorten(error)),
                };
                state.statuses.insert(task_model.clone(), status);
                state.inflight.remove(&task_model);
            }
            sender.send_replace(true);
        });
        Some(receiver)
    }

    fn start_ensure_tts(self: &Arc<Self>, ordered: bool) -> TtsStart {
        let target = self.current_tts_target();
        let key = target_key(&target);
        let mut state = lock_state(self);
        if state.tts_status.state == LocalModelState::Ready && state.tts_ready_key == key {
            return TtsStart::Done;
        }
        if let Some(receiver) = state.tts_inflight.clone() {
            return if state.tts_inflight_key == key {
                TtsStart::Wait(receiver)
            } else {
                TtsStart::WaitThenRetry(receiver)
            };
        }
        state.tts_ready_key.clear();
        state.tts_status = LocalModelStatus::downloading(None, TTS_MODEL, ordered);
        let (sender, receiver) = watch::channel(false);
        state.tts_inflight = Some(receiver.clone());
        state.tts_inflight_key = key.clone();
        drop(state);
        let inner = Arc::clone(self);
        tokio::spawn(async move {
            let runner = Arc::clone(&inner);
            let target_for_load = target.clone();
            let load = move || -> LoadFuture {
                {
                    let mut state = lock_state(&runner);
                    state.tts_status = LocalModelStatus::downloading(None, TTS_MODEL, false);
                }
                runner.run_warm_tts(target_for_load.clone())
            };
            let result = if ordered {
                enqueue_download(DownloadKind::Tts, load).await
            } else {
                load().await
            };
            {
                let mut state = lock_state(&inner);
                match result {
                    Ok(()) => {
                        state.tts_ready_key = key;
                        state.tts_status = LocalModelStatus::ready(None, TTS_MODEL);
                    }
                    Err(error) => {
                        state.tts_status = LocalModelStatus::error(TTS_MODEL, shorten(error));
                    }
                }
                state.tts_inflight = None;
                state.tts_inflight_key.clear();
            }
            sender.send_replace(true);
        });
        TtsStart::Wait(receiver)
    }
}

pub(super) enum TtsStart {
    Done,
    Wait(watch::Receiver<bool>),
    WaitThenRetry(watch::Receiver<bool>),
}

#[derive(Clone)]
pub struct VoiceProvisioner {
    inner: Arc<Inner>,
}

#[path = "provisioning_api.rs"]
mod provisioning_api;
