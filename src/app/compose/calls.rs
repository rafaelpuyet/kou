//! Live call pipeline composition over the composed turn engine and live settings.
use std::path::PathBuf;
use std::sync::Arc;

use crate::app::call::{
    AgentCallResponder, ConfiguredCallSpeaker, ConfiguredCallTranscriber, persist_call_summary,
};
#[cfg(not(feature = "onnx"))]
use crate::gateway::call::EnergyDetectorFactory;
use crate::gateway::call::{
    CallResponder, CallSpeaker, CallTranscriber, LiveCallOptions, LiveCallPipeline, WarmVoice,
};
use crate::llm::stream::Transport;
use crate::voice::asr_local::{DEFAULT_STT_MODEL, hold_asr, resolve_local_stt_model, warm_asr};
use crate::voice::phonon_resident::resident_phonon;
use crate::voice::phonon_runtime::PhononTarget;
use crate::voice::transcribe_types::SttProvider;

use super::ComposedRuntime;
use super::live::RuntimeSettings;

fn local_stt_model(live: &RuntimeSettings) -> String {
    let settings = live.transcribe_settings();
    match settings.provider {
        Some(SttProvider::Local) => resolve_local_stt_model(settings.model.as_deref()),
        _ => DEFAULT_STT_MODEL.to_owned(),
    }
}

fn warm_voice(live: Arc<RuntimeSettings>, data_dir: PathBuf) -> WarmVoice {
    Arc::new(move || {
        let model = local_stt_model(&live);
        tokio::spawn(async move {
            if let Err(error) = warm_asr(&model, None, None).await {
                crate::log_warn!("[call] local STT warm failed: {error}");
            }
        });
        let settings = live.voice_settings();
        let data_dir = data_dir.clone();
        Box::pin(async move {
            if !matches!(settings.provider.as_str(), "" | "phonon") {
                return Ok(());
            }
            let target = PhononTarget {
                language: settings.language,
                voice: settings.voice,
            };
            resident_phonon()
                .warm(&data_dir, &target, settings.speed)
                .await
        })
    })
}

impl<T: Transport + Clone + 'static> ComposedRuntime<T> {
    pub fn call_pipeline(&self, data_dir: impl Into<PathBuf>) -> LiveCallPipeline
    where
        T: Send + Sync + 'static,
    {
        let dir = data_dir.into();
        let voice_dir = dir.clone();
        let responder: Arc<dyn CallResponder> = Arc::new(AgentCallResponder::new(
            Arc::clone(&self.engine),
            self.binding.clone(),
            dir.clone(),
        ));
        let transcriber: Arc<dyn CallTranscriber> = Arc::new(ConfiguredCallTranscriber::new(
            Arc::clone(&self.live),
            dir.clone(),
        ));
        let speaker: Arc<dyn CallSpeaker> = Arc::new(ConfiguredCallSpeaker::new(
            Arc::clone(&self.live),
            dir.clone(),
        ));
        let binding = self.binding.clone();
        let mut options = LiveCallOptions::new(transcriber, speaker, responder);
        options.data_dir = Some(dir.clone());
        #[cfg(feature = "onnx")]
        {
            options.detector = Arc::new(crate::gateway::call::SileroDetectorFactory);
        }
        #[cfg(not(feature = "onnx"))]
        {
            options.detector = Arc::new(EnergyDetectorFactory::default());
        }
        let live = Arc::clone(&self.live);
        options.language = Some(Arc::new(move || live.voice_settings().language));
        if self.base.provisioning_enabled {
            options.warm_voice = Some(warm_voice(Arc::clone(&self.live), voice_dir));
            let live = Arc::clone(&self.live);
            options.hold_voice = Some(Arc::new(move || {
                let release_stt = hold_asr(&local_stt_model(&live));
                let release_voice = resident_phonon().hold();
                Box::new(move || {
                    release_voice();
                    release_stt();
                })
            }));
        }
        options.on_call = Some(Arc::new(move |summary| {
            persist_call_summary(&binding, summary);
        }));
        LiveCallPipeline::new(options)
    }
}
