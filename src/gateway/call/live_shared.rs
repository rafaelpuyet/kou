//! Shared call state: recording, turns and the channel from async work back to the session.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kou_protocol::common::SaidRole;
use kou_protocol::{CallEnding, CallTurn};
use tokio::sync::mpsc;

use super::CallInfo;
use super::live_audio::transcribe_clips;
use super::live_reply::ReplyEvent;
use super::live_types::{CallAbort, CallSummary, CallTranscriber, LiveCallOptions, ReplySink};
use super::on_screen::OnScreen;
use super::recording::Recording;
use crate::gateway::devices::now_ms;

pub(super) enum Internal {
    Transcript {
        my: u64,
        result: Result<String, String>,
    },
    AgentMessage {
        turn: u64,
        text: String,
    },
    Tool {
        turn: u64,
        tool: String,
        detail: String,
    },
    TurnResult {
        turn: u64,
        result: Result<String, String>,
    },
    Reply(ReplyEvent),
    VoiceWarm(Result<(), String>),
    Announce(OnScreen),
}

pub(super) struct SessionSink {
    pub tx: mpsc::UnboundedSender<Internal>,
    pub turn: u64,
    pub abort: CallAbort,
}

impl ReplySink for SessionSink {
    fn message(&self, text: &str) {
        if self.abort.is_aborted() {
            return;
        }
        let _ = self.tx.send(Internal::AgentMessage {
            turn: self.turn,
            text: text.to_owned(),
        });
    }

    fn tool(&self, tool: &str, detail: &str) {
        if self.abort.is_aborted() {
            return;
        }
        let _ = self.tx.send(Internal::Tool {
            turn: self.turn,
            tool: tool.to_owned(),
            detail: detail.to_owned(),
        });
    }
}

pub(super) struct Shared {
    info: CallInfo,
    opts: Arc<LiveCallOptions>,
    started_at: i64,
    initiator: String,
    chat_session_id: Option<String>,
    turns: Mutex<Vec<CallTurn>>,
    recording: Mutex<Option<Recording>>,
    recording_failed: AtomicBool,
}

impl Shared {
    pub fn new(
        info: CallInfo,
        opts: Arc<LiveCallOptions>,
        started_at: i64,
        initiator: String,
        chat_session_id: Option<String>,
    ) -> Self {
        Shared {
            info,
            opts,
            started_at,
            initiator,
            chat_session_id,
            turns: Mutex::new(Vec::new()),
            recording: Mutex::new(None),
            recording_failed: AtomicBool::new(false),
        }
    }

    pub fn set_recording(&self, recording: Recording) {
        *self.recording.lock().expect("call recording") = Some(recording);
    }

    pub fn failed(&self) {
        self.recording_failed.store(true, Ordering::SeqCst);
    }

    pub fn record_turn(&self, turn: CallTurn) {
        self.turns.lock().expect("call turns").push(turn.clone());
        if let Some(recording) = self.recording.lock().expect("call recording").as_mut()
            && recording.turn(&turn).is_err()
        {
            self.failed();
        }
    }

    pub fn record_mic(&self, pcm: &[u8], at: i64) {
        if let Some(recording) = self.recording.lock().expect("call recording").as_mut()
            && recording.mic(pcm, at).is_err()
        {
            self.failed();
        }
    }

    pub fn record_voice(&self, audio: &[u8], at: i64) {
        if let Some(recording) = self.recording.lock().expect("call recording").as_mut()
            && recording.voice(audio, at).is_err()
        {
            self.failed();
        }
    }

    pub fn record_interrupt(&self, at: i64) {
        if let Some(recording) = self.recording.lock().expect("call recording").as_mut() {
            recording.interrupt(at);
        }
    }

    pub fn finish(&self, ended_at: i64, ending: CallEnding) {
        let recording = self.recording.lock().expect("call recording").take();
        let failed = self.recording_failed.load(Ordering::SeqCst);
        let audio = if let Some(recording) = recording {
            match recording.finish(ended_at, !failed) {
                Ok(_) => Some(if failed { "incomplete" } else { "ready" }.to_owned()),
                Err(_) => Some("incomplete".to_owned()),
            }
        } else if failed {
            Some("incomplete".to_owned())
        } else {
            None
        };
        let turns = self.turns.lock().expect("call turns").clone();
        if turns.is_empty() && self.opts.data_dir.is_none() {
            return;
        }
        if let Some(on_call) = &self.opts.on_call {
            on_call(CallSummary {
                id: self.info.id.clone(),
                started_at: self.started_at,
                ended_at,
                turns,
                ending: if ending == CallEnding::Hangup {
                    CallEnding::Hangup
                } else {
                    CallEnding::Interrupted
                },
                audio,
                chat_session_id: self.chat_session_id.clone(),
                initiator: self.initiator.clone(),
            });
        }
    }
}

/// Ending the call must not lose the last sentence from its history.
pub(super) async fn hear_last_words(
    shared: &Shared,
    clips: Vec<Vec<u8>>,
    transcriber: Arc<dyn CallTranscriber>,
) -> String {
    let said = match tokio::time::timeout(
        Duration::from_millis(35_000),
        transcribe_clips(&clips, transcriber.as_ref()),
    )
    .await
    {
        Ok(Ok(text)) => text.trim().to_owned(),
        _ => String::new(),
    };
    if !said.is_empty() {
        shared.record_turn(CallTurn::Said {
            role: SaidRole::User,
            text: said.clone(),
            at: now_ms(),
        });
    }
    said
}
