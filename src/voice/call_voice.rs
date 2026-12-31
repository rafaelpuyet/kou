//! Voice adapters that connect the live call pipeline to transcription and synthesis.
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

use crate::gateway::call::{CallSpeaker, CallTranscriber};
use crate::voice::speak::{VoiceRuntimeDeps, VoiceSettings, synthesize_voice_bytes};
use crate::voice::transcribe_core::{TranscribeOpts, TranscribeResult, transcribe_audio};

pub struct VoiceCallTranscriber {
    opts: TranscribeOpts,
}

impl VoiceCallTranscriber {
    pub fn new(opts: TranscribeOpts) -> Self {
        VoiceCallTranscriber { opts }
    }
}

impl CallTranscriber for VoiceCallTranscriber {
    fn transcribe(
        &self,
        wav: Vec<u8>,
        name: String,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> {
        let mut opts = self.opts.clone();
        opts.filename = Some(name);
        Box::pin(async move {
            match transcribe_audio(&wav, &opts).await? {
                TranscribeResult::Ok { text, .. } => Ok(text),
                TranscribeResult::Degraded { message, .. } => Err(message),
            }
        })
    }
}

pub struct VoiceCallSpeaker {
    settings: VoiceSettings,
    dir: PathBuf,
    deps: Arc<VoiceRuntimeDeps>,
}

impl VoiceCallSpeaker {
    pub fn new(settings: VoiceSettings, dir: impl Into<PathBuf>, deps: VoiceRuntimeDeps) -> Self {
        VoiceCallSpeaker {
            settings,
            dir: dir.into(),
            deps: Arc::new(deps),
        }
    }
}

impl CallSpeaker for VoiceCallSpeaker {
    fn speak(&self, text: String) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, String>> + Send>> {
        let settings = self.settings.clone();
        let dir = self.dir.clone();
        let deps = Arc::clone(&self.deps);
        Box::pin(async move {
            let speech = synthesize_voice_bytes(&text, &settings, &dir, deps.as_ref()).await?;
            Ok(speech.audio)
        })
    }
}
