//! Contracts injected into the live call pipeline and the options of one call.
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use kou_protocol::{CallEnding, CallTurn};
use tokio::sync::watch;

use super::channel::VoiceChannel;
use super::live_hearing::SpeechModel;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Turns one utterance (WAV audio) into text.
pub trait CallTranscriber: Send + Sync {
    fn transcribe(&self, wav: Vec<u8>, name: String) -> BoxFuture<'static, Result<String, String>>;
}

/// Synthesizes one sentence into WAV audio bytes.
pub trait CallSpeaker: Send + Sync {
    fn speak(&self, text: String) -> BoxFuture<'static, Result<Vec<u8>, String>>;
}

/// Cancellation shared between a call turn and the agent runtime.
#[derive(Clone, Debug)]
pub struct CallAbort {
    flag: Arc<AtomicBool>,
    tx: Arc<watch::Sender<bool>>,
}

impl Default for CallAbort {
    fn default() -> Self {
        Self::new()
    }
}

impl CallAbort {
    pub fn new() -> Self {
        let (tx, _) = watch::channel(false);
        CallAbort {
            flag: Arc::new(AtomicBool::new(false)),
            tx: Arc::new(tx),
        }
    }

    pub fn cancel(&self) {
        if !self.flag.swap(true, Ordering::SeqCst) {
            let _ = self.tx.send(true);
        }
    }

    pub fn is_aborted(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    pub async fn cancelled(&self) {
        let mut rx = self.tx.subscribe();
        while !*rx.borrow() {
            if rx.changed().await.is_err() {
                break;
            }
        }
    }
}

pub struct CallTurnRequest {
    pub text: String,
    pub call_id: String,
    pub session_id: Option<String>,
    pub chat_session_id: Option<String>,
    pub note: bool,
    pub abort: CallAbort,
    /// The call's open channel; without one the answer is a single turn.
    pub voice: Option<Arc<VoiceChannel>>,
}

/// Streaming output of the agent turn: what it says and the tools it runs.
pub trait ReplySink: Send + Sync {
    fn message(&self, text: &str);
    fn tool(&self, tool: &str, detail: &str);
}

/// Runs the agent turn for what the person said and returns the final text.
pub trait CallResponder: Send + Sync {
    fn respond(
        &self,
        request: CallTurnRequest,
        sink: Arc<dyn ReplySink>,
    ) -> BoxFuture<'static, Result<String, String>>;
}

/// Call-mode services the non-realtime `/call` route borrows from the attached pipeline.
#[derive(Clone)]
pub struct CallServices {
    pub transcriber: Arc<dyn CallTranscriber>,
    pub responder: Arc<dyn CallResponder>,
    pub speaker: Arc<dyn CallSpeaker>,
}

/// Creates one independent speech detector per connection.
pub trait DetectorFactory: Send + Sync {
    fn create(&self) -> Box<dyn SpeechModel + Send>;
}

/// Detect speech from frame energy: enough for local/tests, no model download needed.
#[derive(Debug, Clone, Copy)]
pub struct EnergySpeechModel {
    threshold: f32,
}

impl EnergySpeechModel {
    pub fn new(threshold: f32) -> Self {
        EnergySpeechModel { threshold }
    }
}

impl Default for EnergySpeechModel {
    fn default() -> Self {
        EnergySpeechModel { threshold: 0.02 }
    }
}

impl SpeechModel for EnergySpeechModel {
    fn speech_probability(&mut self, frame: &[f32]) -> f32 {
        if frame.is_empty() {
            return 0.0;
        }
        let energy = frame.iter().map(|sample| sample * sample).sum::<f32>() / frame.len() as f32;
        let rms = energy.sqrt();
        if rms >= self.threshold { 1.0 } else { 0.0 }
    }

    fn reset(&mut self) {}
}

#[derive(Debug, Clone, Copy, Default)]
pub struct EnergyDetectorFactory {
    pub threshold: f32,
}

impl DetectorFactory for EnergyDetectorFactory {
    fn create(&self) -> Box<dyn SpeechModel + Send> {
        Box::new(EnergySpeechModel::new(self.threshold))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CallSummary {
    pub id: String,
    pub started_at: i64,
    pub ended_at: i64,
    pub turns: Vec<CallTurn>,
    pub ending: CallEnding,
    pub audio: Option<String>,
    pub chat_session_id: Option<String>,
    pub initiator: String,
}

impl CallSummary {
    pub fn initiator_title(&self) -> Option<String> {
        None
    }
}

pub type WarmVoice = Arc<dyn Fn() -> BoxFuture<'static, Result<(), String>> + Send + Sync>;
pub type VoiceRelease = Box<dyn Fn() + Send + Sync>;

/// Everything a live call needs from its environment.
pub struct LiveCallOptions {
    pub transcriber: Arc<dyn CallTranscriber>,
    pub speaker: Arc<dyn CallSpeaker>,
    pub responder: Arc<dyn CallResponder>,
    pub detector: Arc<dyn DetectorFactory>,
    pub data_dir: Option<PathBuf>,
    pub initiator: String,
    pub context: Option<String>,
    pub voice_limit_ms: u64,
    pub first_voice_limit_ms: u64,
    pub on_call: Option<Arc<dyn Fn(CallSummary) + Send + Sync>>,
    pub language: Option<Arc<dyn Fn() -> String + Send + Sync>>,
    /// Prepares the voice when a call opens; without it the voice is ready at once.
    pub warm_voice: Option<WarmVoice>,
    /// Keeps the voice models loaded until the returned release is called.
    pub hold_voice: Option<Arc<dyn Fn() -> VoiceRelease + Send + Sync>>,
}

impl LiveCallOptions {
    pub fn new(
        transcriber: Arc<dyn CallTranscriber>,
        speaker: Arc<dyn CallSpeaker>,
        responder: Arc<dyn CallResponder>,
    ) -> Self {
        LiveCallOptions {
            transcriber,
            speaker,
            responder,
            detector: Arc::new(EnergyDetectorFactory::default()),
            data_dir: None,
            initiator: "user".to_owned(),
            context: None,
            voice_limit_ms: 60_000,
            first_voice_limit_ms: 180_000,
            on_call: None,
            language: None,
            warm_voice: None,
            hold_voice: None,
        }
    }

    pub fn with_detector(mut self, detector: Arc<dyn DetectorFactory>) -> Self {
        self.detector = detector;
        self
    }

    pub fn with_data_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.data_dir = Some(dir.into());
        self
    }

    pub fn with_context(mut self, context: impl Into<String>) -> Self {
        self.context = Some(context.into());
        self
    }
}
