//! What the person says: when they start and stop, the text it becomes and the turn it opens.
use std::time::Duration;

use kou_protocol::{CallLiveServerEvent, CallTurn};

use super::super::channel::VoiceChannel;
use super::super::live_audio::{add_clip, transcribe_clips};
use super::super::live_hearing::HearingEvent;
use super::super::live_shared::{Internal, SessionSink};
use super::super::live_types::{CallAbort, CallTurnRequest};
use super::super::live_words::say;
use crate::gateway::devices::now_ms;

use super::{CurrentTurn, LiveCallSession, Transcribing};
use std::sync::Arc;

impl LiveCallSession {
    pub(super) fn record_interrupt(&self, at: i64) {
        self.shared.record_interrupt(at);
    }

    pub(super) fn keep(&self, turn: CallTurn) {
        self.shared.record_turn(turn);
    }

    pub(super) fn silence(&mut self) {
        if let Some(current) = self.current.take() {
            current.abort.cancel();
        }
        self.reply_epoch += 1;
        self.reply.drop_epoch(self.reply_epoch);
        self.reply_active = false;
    }

    pub(super) fn start_understand(&mut self, clips: Vec<Vec<u8>>) {
        self.heard += 1;
        let my = self.heard;
        self.transcribing = Some(Transcribing {
            clips: clips.clone(),
        });
        let tx = self.tx.clone();
        let transcriber = Arc::clone(&self.opts.transcriber);
        tokio::spawn(async move {
            let limit = 35_000u64.saturating_mul(clips.len() as u64);
            let result = match tokio::time::timeout(
                Duration::from_millis(limit),
                transcribe_clips(&clips, transcriber.as_ref()),
            )
            .await
            {
                Ok(result) => result,
                Err(_) => Err("transcription took too long".to_owned()),
            };
            let _ = tx.send(Internal::Transcript { my, result });
        });
    }

    pub(super) fn take_speech(&mut self, pcm: Vec<u8>) -> Vec<Vec<u8>> {
        let clips = self.continuation.take().unwrap_or_default();
        add_clip(clips, &pcm)
    }

    pub(super) fn speech_started(&mut self, out: &mut Vec<CallLiveServerEvent>) {
        self.continuation = self.transcribing.as_ref().map(|item| item.clips.clone());
        self.heard += 1;
        self.reply.pause(now_ms());
        out.push(CallLiveServerEvent::SpeechStart);
        self.record_interrupt(now_ms());
    }

    pub(super) fn speech_ended(&mut self, pcm: Vec<u8>, out: &mut Vec<CallLiveServerEvent>) {
        let clips = self.take_speech(pcm);
        if clips.is_empty() {
            self.not_speech();
            out.push(CallLiveServerEvent::SpeechDiscarded);
            return;
        }
        out.push(CallLiveServerEvent::SpeechEnd);
        self.start_understand(clips);
    }

    pub(super) fn not_speech(&mut self) -> bool {
        self.transcribing = None;
        self.reply.resume();
        self.reply_active || self.current.is_some()
    }

    pub(super) fn handle_hearing(
        &mut self,
        events: Vec<HearingEvent>,
        out: &mut Vec<CallLiveServerEvent>,
    ) {
        for event in events {
            match event {
                HearingEvent::Pending => out.push(CallLiveServerEvent::SpeechPending),
                HearingEvent::Start => self.speech_started(out),
                HearingEvent::End(pcm) => {
                    crate::log_info!("[call] speech end ({} bytes)", pcm.len());
                    self.speech_ended(pcm, out)
                }
                HearingEvent::Discarded => out.push(CallLiveServerEvent::SpeechDiscarded),
            }
        }
    }

    pub(super) fn request(&self, text: &str, note: bool, abort: CallAbort) -> CallTurnRequest {
        CallTurnRequest {
            text: text.to_owned(),
            call_id: self.info.id.clone(),
            session_id: self.info.session_id.clone(),
            chat_session_id: self.chat_session_id.clone(),
            note,
            abort,
            voice: Some(Arc::clone(&self.voice)),
        }
    }

    pub(super) fn respond(&mut self, text: &str, note: bool) {
        self.silence();
        if self.voice.closed() {
            // Its run ended before the call did: what comes next opens another one.
            self.voice = VoiceChannel::from_user();
            self.owned = false;
        }
        self.turn_count += 1;
        let id = self.turn_count;
        let abort = CallAbort::new();
        self.current = Some(CurrentTurn {
            id,
            number: self.turn_count,
            abort: abort.clone(),
            messages: Vec::new(),
            finished: false,
        });
        let request = self.request(text, note, abort.clone());
        let sink = Arc::new(SessionSink {
            tx: self.tx.clone(),
            turn: id,
            abort,
        });
        let spoken = say(self.opts.responder.as_ref(), request, sink, self.owned);
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let result = spoken.await;
            let _ = tx.send(Internal::TurnResult { turn: id, result });
        });
    }
}
