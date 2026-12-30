use super::*;

use crate::voice::cohere_local::configure_voice_data_dir;

impl VoiceProvisioner {
    pub fn new(data_dir: impl Into<PathBuf>, deps: VoiceProvisionerDeps) -> Self {
        let data_dir = data_dir.into();
        configure_voice_data_dir(&data_dir);
        Self {
            inner: Arc::new(Inner {
                data_dir,
                deps,
                state: Mutex::new(InnerState {
                    statuses: BTreeMap::new(),
                    inflight: BTreeMap::new(),
                    current_stt_model: DEFAULT_STT_MODEL.to_owned(),
                    tts_status: LocalModelStatus::idle(TTS_MODEL),
                    tts_ready_key: String::new(),
                    tts_inflight: None,
                    tts_inflight_key: String::new(),
                }),
            }),
        }
    }

    fn provision_stt(&self, model: &str, select: bool) {
        let normalized = resolve_local_stt_model(Some(model));
        {
            let mut state = lock_state(&self.inner);
            if select {
                state.current_stt_model = normalized.clone();
            }
            if state.inflight.contains_key(&normalized) {
                return;
            }
            if state
                .statuses
                .get(&normalized)
                .is_some_and(|status| status.state == LocalModelState::Ready)
            {
                return;
            }
        }
        if self.inner.stt_cached(&normalized) {
            let mut state = lock_state(&self.inner);
            state.statuses.insert(
                normalized.clone(),
                LocalModelStatus::ready(Some(1.0), &normalized),
            );
            return;
        }
        let _ = self.inner.start_ensure_stt(&normalized, select, true);
    }

    fn provision_tts(&self) {
        let target = self.inner.current_tts_target();
        let key = target_key(&target);
        {
            let state = lock_state(&self.inner);
            if state.tts_status.state == LocalModelState::Ready && state.tts_ready_key == key {
                return;
            }
            if state.tts_inflight.is_some() {
                return;
            }
        }
        if self.inner.tts_cached(&target) {
            let mut state = lock_state(&self.inner);
            state.tts_ready_key = key;
            state.tts_status = LocalModelStatus::ready(None, TTS_MODEL);
            return;
        }
        let _ = self.inner.start_ensure_tts(true);
    }

    /// Starts provisioning without blocking.
    pub fn start(&self, opts: StartOptions) {
        let selected = resolve_local_stt_model(opts.stt_model.as_deref());
        if selected != DEFAULT_STT_MODEL {
            self.provision_stt(DEFAULT_STT_MODEL, false);
        }
        self.provision_stt(&selected, true);
        if opts.tts != Some(false) {
            self.provision_tts();
        }
    }

    pub async fn ensure_stt(&self, model: &str, opts: EnsureSttOptions) {
        let select = opts.select != Some(false);
        let ordered = opts.ordered == Some(true);
        if let Some(receiver) = self.inner.start_ensure_stt(model, select, ordered) {
            wait_finished(receiver).await;
        }
    }

    pub async fn ensure_tts(&self, opts: EnsureTtsOptions) {
        let ordered = opts.ordered == Some(true);
        loop {
            match self.inner.start_ensure_tts(ordered) {
                TtsStart::Done => return,
                TtsStart::Wait(receiver) => {
                    wait_finished(receiver).await;
                    return;
                }
                TtsStart::WaitThenRetry(receiver) => {
                    wait_finished(receiver).await;
                }
            }
        }
    }

    /// Starts provisioning of the selected voice again after a settings change.
    pub fn refresh_tts(&self) {
        match self.inner.start_ensure_tts(false) {
            TtsStart::Done | TtsStart::Wait(_) => {}
            TtsStart::WaitThenRetry(receiver) => {
                let provisioner = self.clone();
                tokio::spawn(async move {
                    wait_finished(receiver).await;
                    let _ = provisioner.ensure_tts(EnsureTtsOptions::default()).await;
                });
            }
        }
    }

    /// Starts provisioning of a newly selected local STT model after a settings change.
    pub fn refresh_stt(&self, model: &str) {
        let _ = self.inner.start_ensure_stt(model, true, false);
    }

    pub fn status_for_stt(&self, model: Option<&str>) -> LocalModelStatus {
        let state = lock_state(&self.inner);
        let requested = model
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| state.current_stt_model.clone());
        let key = resolve_local_stt_model(Some(&requested));
        state
            .statuses
            .get(&key)
            .cloned()
            .unwrap_or_else(|| LocalModelStatus::idle(&key))
    }

    pub fn status_tts(&self) -> LocalModelStatus {
        lock_state(&self.inner).tts_status.clone()
    }

    pub fn snapshot(&self) -> VoiceModelsStatus {
        VoiceModelsStatus {
            stt: self.status_for_stt(None),
            tts: self.status_tts(),
        }
    }

    /// Triggers requested local downloads and returns the current status.
    pub fn prepare(&self, opts: VoicePrepareOptions) -> VoiceModelsStatus {
        let has_stt = opts
            .stt_model
            .as_deref()
            .map(str::trim)
            .is_some_and(|value| !value.is_empty());
        if has_stt {
            let model = opts.stt_model.as_deref().unwrap_or(DEFAULT_STT_MODEL);
            let _ = self.inner.start_ensure_stt(model, true, true);
        }
        if opts.tts == Some(true) {
            let _ = self.inner.start_ensure_tts(true);
        }
        if !has_stt && opts.tts.is_none() {
            let _ = self.inner.start_ensure_stt(DEFAULT_STT_MODEL, true, true);
            let _ = self.inner.start_ensure_tts(true);
        }
        self.snapshot()
    }
}
