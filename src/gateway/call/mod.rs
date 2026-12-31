//! Live call pipeline: the boundary between the call WebSocket and speech processing.
pub mod call_mode;
mod call_upload;
pub mod channel;
mod invite_events;
pub mod invites;
pub mod live;
pub mod live_audio;
pub mod live_hearing;
pub mod live_reply;
pub mod live_session;
mod live_shared;
pub mod live_types;
mod live_words;
pub mod mono;
mod notify;
pub mod on_screen;
pub mod pipeline;
pub mod recording;
mod recording_opus;
pub(crate) mod recording_recover;
pub mod registry;
pub mod routes;
pub mod sentences;
#[cfg(feature = "onnx")]
mod silero;
pub mod speech_gate;
pub mod vad;

use kou_protocol::{CallEnding, CallLiveServerEvent, ClientEventName};

pub use invites::{CallInvites, InviteEvent, InviteIdentity, InviteRequest, InviteResult};
pub use live_session::LiveCallSession;
pub use live_types::{
    CallAbort, CallResponder, CallServices, CallSpeaker, CallSummary, CallTranscriber,
    CallTurnRequest, DetectorFactory, EnergyDetectorFactory, EnergySpeechModel, LiveCallOptions,
    ReplySink, WarmVoice,
};
pub use on_screen::{OnScreen, on_screen_phrase};
pub use pipeline::LiveCallPipeline;
pub use recording::{
    IncompleteCall, Recording, call_audio_path, end_call_record, incomplete_calls,
    start_call_record,
};
pub use recording_recover::{RecoveredCall, recover_call};
pub use registry::{CallRegistry, CallStatus, DisconnectOutcome};
pub use routes::message_call;
pub use sentences::take_sentences;
#[cfg(feature = "onnx")]
pub use silero::SileroDetectorFactory;
pub use speech_gate::{GateDecision, SpeechGate};

pub fn new_call_id() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::rng().fill(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "call-{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// Call microphone format: 16-bit little-endian PCM, mono, 16 kHz.
pub const SAMPLE_RATE: u32 = 16_000;
/// One detector frame is 512 samples (32 ms).
pub const FRAME_MS: u32 = 32;

#[derive(Debug, Clone)]
pub struct CallInfo {
    pub id: String,
    pub device: String,
    pub session_id: Option<String>,
}

/// Turns call audio and client events into call events. Inject a custom implementation to
/// replace the default placeholder pipeline.
pub trait CallPipeline: Send + Sync {
    fn open(&self, call: &CallInfo) -> Box<dyn CallSession>;
    fn open_invited(&self, call: &CallInfo, _invite: &InviteIdentity) -> Box<dyn CallSession> {
        self.open(call)
    }
    fn services(&self) -> Option<CallServices> {
        None
    }
    fn voice_ready(&self) -> bool {
        true
    }
}

/// One open call's state inside a pipeline.
pub trait CallSession: Send {
    fn start(&mut self) -> Vec<CallLiveServerEvent>;
    fn audio(&mut self, pcm: &[u8]) -> Vec<CallLiveServerEvent>;
    fn client_event(&mut self, event: ClientEventName) -> Vec<CallLiveServerEvent>;
    fn resume(&mut self) -> Vec<CallLiveServerEvent> {
        vec![CallLiveServerEvent::Listening]
    }
    /// The device lost its resumable connection; the call keeps going while it waits.
    fn pause(&mut self) {}
    /// Events produced by work that finished between socket frames.
    fn poll(&mut self) -> Vec<CallLiveServerEvent> {
        Vec::new()
    }
    fn announce(&mut self, _kind: OnScreen) {}
    fn close(&mut self, ending: CallEnding);
}

/// Accepts call audio and client actions while local speech detection and synthesis are not
/// attached. It reports the missing speech processor once instead of pretending to transcribe.
#[derive(Debug, Default, Clone, Copy)]
pub struct DefaultCallPipeline;

impl CallPipeline for DefaultCallPipeline {
    fn open(&self, _call: &CallInfo) -> Box<dyn CallSession> {
        Box::new(DefaultCallSession {
            audio_error_sent: false,
        })
    }
}

struct DefaultCallSession {
    audio_error_sent: bool,
}

impl CallSession for DefaultCallSession {
    fn start(&mut self) -> Vec<CallLiveServerEvent> {
        vec![
            CallLiveServerEvent::VoiceReady,
            CallLiveServerEvent::Listening,
        ]
    }

    fn audio(&mut self, pcm: &[u8]) -> Vec<CallLiveServerEvent> {
        if pcm.is_empty() || self.audio_error_sent {
            return Vec::new();
        }
        self.audio_error_sent = true;
        vec![CallLiveServerEvent::Error {
            message: "live call speech processing is not available on this instance".to_owned(),
        }]
    }

    fn client_event(&mut self, event: ClientEventName) -> Vec<CallLiveServerEvent> {
        match event {
            ClientEventName::Interrupt => vec![CallLiveServerEvent::Interrupted],
            ClientEventName::Mute => Vec::new(),
        }
    }

    fn close(&mut self, _ending: CallEnding) {}
}
