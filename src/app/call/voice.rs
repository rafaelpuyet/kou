//! Voice adapters used by the composed live call pipeline.
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

use crate::app::compose::live::RuntimeSettings;
use crate::gateway::call::{CallSpeaker, CallTranscriber};
use crate::voice::call_voice::{VoiceCallSpeaker, VoiceCallTranscriber};
use crate::voice::phonon_resident::resident_phonon;
use crate::voice::phonon_runtime::PhononTarget;
use crate::voice::phonon_runtime::phonon_assets_cached;
use crate::voice::speak::VoiceRuntimeDeps;
use crate::voice::transcribe_core::{SttProvider, TranscribeOpts};

pub struct ConfiguredCallTranscriber {
    live: Arc<RuntimeSettings>,
    data_dir: PathBuf,
}

impl ConfiguredCallTranscriber {
    pub fn new(live: Arc<RuntimeSettings>, data_dir: PathBuf) -> Self {
        ConfiguredCallTranscriber { live, data_dir }
    }
}

impl CallTranscriber for ConfiguredCallTranscriber {
    fn transcribe(
        &self,
        wav: Vec<u8>,
        name: String,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        let settings = self.live.transcribe_settings();
        let data_dir = self.data_dir.clone();
        Box::pin(async move {
            let mut opts = TranscribeOpts::from(&settings);
            let provider = settings.provider.unwrap_or(SttProvider::Local);
            let local_model =
                crate::voice::asr_local::resolve_local_stt_model(settings.model.as_deref());
            let local_ready =
                crate::voice::cohere_runtime::is_cohere_cached(&data_dir, &local_model);
            let remote_ready = settings
                .base_url
                .as_deref()
                .is_some_and(|value| !value.trim().is_empty())
                && settings
                    .model
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty());
            match provider {
                SttProvider::Local if !local_ready => {
                    return Err(
                        "Speech transcription is not configured: download the local transcription model or configure a remote STT provider in Settings."
                            .to_owned(),
                    );
                }
                SttProvider::Openai if !remote_ready => {
                    return Err(
                        "Speech transcription is not configured: set the remote STT base URL and model in Settings."
                            .to_owned(),
                    );
                }
                SttProvider::Auto if !local_ready && !remote_ready => {
                    return Err(
                        "Speech transcription is not configured: download the local transcription model or configure a remote STT provider in Settings."
                            .to_owned(),
                    );
                }
                SttProvider::Auto if !local_ready => opts.provider = Some(SttProvider::Openai),
                SttProvider::Auto if !remote_ready => opts.provider = Some(SttProvider::Local),
                _ => {}
            }
            crate::voice::cohere_local::configure_voice_data_dir(&data_dir);
            VoiceCallTranscriber::new(opts).transcribe(wav, name).await
        })
    }
}

pub struct ConfiguredCallSpeaker {
    live: Arc<RuntimeSettings>,
    data_dir: PathBuf,
}

impl ConfiguredCallSpeaker {
    pub fn new(live: Arc<RuntimeSettings>, data_dir: PathBuf) -> Self {
        ConfiguredCallSpeaker { live, data_dir }
    }
}

impl CallSpeaker for ConfiguredCallSpeaker {
    fn speak(&self, text: String) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, String>> + Send>> {
        let settings = self.live.voice_settings();
        let dir = self.data_dir.clone();
        Box::pin(async move {
            let deps = VoiceRuntimeDeps {
                phonon: Some(Arc::new(|request| {
                    Box::pin(async move {
                        let target = PhononTarget {
                            language: request.language.clone(),
                            voice: request.voice.clone(),
                        };
                        if !phonon_assets_cached(&request.data_dir, &target) {
                            return Err(
                                "the local voice is not ready: download the voice model in Settings"
                                    .to_owned(),
                            );
                        }
                        resident_phonon().run_aside(request).await
                    })
                })),
                http: None,
                command_timeout_ms: None,
            };
            let speaker = VoiceCallSpeaker::new(settings, dir, deps);
            speaker.speak(text).await
        })
    }
}
