//! Live call protocol: the NDJSON stream, the WebSocket session and its audio queries.
use serde::{Deserialize, Serialize};

use crate::common::CallTurn;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CallQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum CallNdjsonEvent {
    Transcript { text: String },
    Text { delta: String },
    Audio { format: WavFormat, data: String },
    Error { message: String },
    Done { text: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WavFormat {
    Wav,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CallMessage {
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CallLiveQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// `1`: the app comes back to its call after losing the connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resumable: Option<String>,
    /// Call to come back to; answered with 410 once it is over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<String>,
}

/// Events the server sends over `/call/live`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum CallLiveServerEvent {
    #[serde(rename = "ready")]
    Ready {
        listening: bool,
        #[serde(rename = "voiceReady")]
        voice_ready: bool,
        #[serde(rename = "sampleRate")]
        sample_rate: u32,
        #[serde(rename = "frameMs")]
        frame_ms: u32,
        #[serde(rename = "callId", default, skip_serializing_if = "Option::is_none")]
        call_id: Option<String>,
        /// Only when a device comes back: everything said and done so far.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turns: Option<Vec<CallTurn>>,
    },
    /// Heartbeat for a resumable app: several seconds without any event mean a dead connection.
    #[serde(rename = "ping")]
    Ping,
    #[serde(rename = "voice-ready")]
    VoiceReady,
    #[serde(rename = "listening")]
    Listening,
    #[serde(rename = "speech-pending")]
    SpeechPending,
    #[serde(rename = "speech-start")]
    SpeechStart,
    #[serde(rename = "speech-end")]
    SpeechEnd,
    #[serde(rename = "speech-discarded")]
    SpeechDiscarded,
    #[serde(rename = "interrupted")]
    Interrupted,
    #[serde(rename = "transcript")]
    Transcript { text: String, at: i64 },
    #[serde(rename = "message-start")]
    MessageStart { id: String, at: i64 },
    #[serde(rename = "text")]
    Text { id: String, delta: String, at: i64 },
    #[serde(rename = "message")]
    Message { id: String, text: String, at: i64 },
    #[serde(rename = "tool")]
    Tool {
        tool: String,
        detail: String,
        at: i64,
    },
    #[serde(rename = "audio")]
    Audio { format: WavFormat, data: String },
    #[serde(rename = "done")]
    Done {
        text: String,
        messages: Vec<CallMessage>,
    },
    #[serde(rename = "error")]
    Error { message: String },
}

/// JSON frames sent by the client over `/call/live`; microphone audio is raw PCM16LE binary.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientEventName {
    Interrupt,
    Mute,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct CallLiveClientEvent {
    #[serde(rename = "type")]
    pub event: ClientEventName,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CallAudioQuery {
    pub id: String,
}
