//! One open call: hears the person, runs their turns and speaks the replies.
mod speech;
mod turns;

use std::sync::Arc;
use std::sync::atomic::AtomicU64;
use std::time::Instant;

use kou_protocol::{CallEnding, CallLiveServerEvent, CallMessage, ClientEventName};
use tokio::sync::mpsc;

use super::call_mode::{CallCut, worker_call_opening};
use super::channel::VoiceChannel;
use super::invites::InviteIdentity;
use super::live_hearing::Hearing;
use super::live_reply::{ReplyEvent, SpokenReply};
use super::live_shared::{Internal, SessionSink, Shared, hear_last_words};
use super::live_types::{CallAbort, LiveCallOptions, VoiceRelease};
use super::live_words::HandOver;
use super::on_screen::OnScreen;
use super::recording::Recording;
use super::{CallInfo, CallSession};
use crate::gateway::devices::now_ms;

pub(super) struct CurrentTurn {
    pub id: u64,
    pub number: u64,
    pub abort: CallAbort,
    pub messages: Vec<CallMessage>,
    pub finished: bool,
}

pub(super) struct Transcribing {
    pub clips: Vec<Vec<u8>>,
}

struct LostState {
    at: i64,
    clips: Option<Vec<Vec<u8>>>,
}

pub struct LiveCallSession {
    info: CallInfo,
    opts: Arc<LiveCallOptions>,
    shared: Arc<Shared>,
    tx: mpsc::UnboundedSender<Internal>,
    rx: mpsc::UnboundedReceiver<Internal>,
    reply: SpokenReply,
    reply_epoch: u64,
    reply_active: bool,
    hearing: Hearing,
    ended: bool,
    ready: bool,
    voice: Arc<VoiceChannel>,
    owned: bool,
    context: Option<String>,
    chat_session_id: Option<String>,
    heard: u64,
    turn_count: u64,
    current: Option<CurrentTurn>,
    transcribing: Option<Transcribing>,
    continuation: Option<Vec<Vec<u8>>>,
    lost: Option<LostState>,
    voice_limit: Arc<AtomicU64>,
    release_voice: Option<VoiceRelease>,
    announced: u64,
}

impl LiveCallSession {
    pub fn new(
        call: &CallInfo,
        opts: Arc<LiveCallOptions>,
        invite: Option<InviteIdentity>,
    ) -> Self {
        let started_at = now_ms();
        let owner = invite
            .as_ref()
            .and_then(|invite| invite.owner.clone())
            .filter(|owner| !owner.closed());
        let owned = owner.is_some();
        let voice = owner.unwrap_or_else(VoiceChannel::from_user);
        let initiator = invite
            .as_ref()
            .map(|invite| invite.initiator.clone())
            .unwrap_or_else(|| opts.initiator.clone());
        let context = invite
            .as_ref()
            .and_then(|invite| invite.context.clone())
            .or_else(|| opts.context.clone());
        let chat_session_id = invite
            .as_ref()
            .and_then(|invite| invite.chat_session_id.clone())
            .or_else(|| call.session_id.clone());
        let shared = Arc::new(Shared::new(
            call.clone(),
            Arc::clone(&opts),
            started_at,
            initiator.clone(),
            chat_session_id.clone(),
        ));
        if let Some(data_dir) = &opts.data_dir {
            match Recording::new(
                data_dir,
                &call.id,
                started_at,
                &initiator,
                chat_session_id.as_deref(),
            ) {
                Ok(recording) => shared.set_recording(recording),
                Err(_) => shared.failed(),
            }
        }
        let (tx, rx) = mpsc::unbounded_channel();
        let (reply_tx, mut reply_rx) = mpsc::unbounded_channel::<ReplyEvent>();
        let forward = tx.clone();
        tokio::spawn(async move {
            while let Some(event) = reply_rx.recv().await {
                if forward.send(Internal::Reply(event)).is_err() {
                    break;
                }
            }
        });
        let voice_limit = Arc::new(AtomicU64::new(if opts.warm_voice.is_some() {
            opts.first_voice_limit_ms
        } else {
            opts.voice_limit_ms
        }));
        let reply = SpokenReply::spawn(
            Arc::clone(&opts.speaker),
            Arc::clone(&voice_limit),
            reply_tx,
        );
        let release_voice = opts.hold_voice.as_ref().map(|hold| hold());
        let hearing = Hearing::new(opts.detector.create());
        LiveCallSession {
            info: call.clone(),
            opts,
            shared,
            tx,
            rx,
            reply,
            reply_epoch: 0,
            reply_active: false,
            hearing,
            ended: false,
            ready: true,
            voice,
            owned,
            context,
            chat_session_id,
            heard: 0,
            turn_count: 0,
            current: None,
            transcribing: None,
            continuation: None,
            lost: None,
            voice_limit,
            release_voice,
            announced: 0,
        }
    }
}

impl CallSession for LiveCallSession {
    fn start(&mut self) -> Vec<CallLiveServerEvent> {
        if self.owned {
            self.respond("[Call answered. Speak first.]", true);
        } else if let Some(context) = self.context.clone() {
            self.respond(&worker_call_opening(&context), true);
        }
        let Some(warm) = &self.opts.warm_voice else {
            return vec![
                CallLiveServerEvent::VoiceReady,
                CallLiveServerEvent::Listening,
            ];
        };
        let warming = warm();
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let _ = tx.send(Internal::VoiceWarm(warming.await));
        });
        vec![CallLiveServerEvent::Listening]
    }

    fn announce(&mut self, kind: OnScreen) {
        let _ = self.tx.send(Internal::Announce(kind));
    }

    fn audio(&mut self, pcm: &[u8]) -> Vec<CallLiveServerEvent> {
        if self.ended {
            return Vec::new();
        }
        self.shared.record_mic(pcm, now_ms());
        let mut hearing_events = Vec::new();
        self.hearing.feed(pcm, &mut hearing_events);
        let mut out = Vec::new();
        self.handle_hearing(hearing_events, &mut out);
        out
    }

    fn client_event(&mut self, event: ClientEventName) -> Vec<CallLiveServerEvent> {
        if self.ended {
            return Vec::new();
        }
        let mut out = Vec::new();
        match event {
            ClientEventName::Mute => {
                let mut hearing_events = Vec::new();
                self.hearing.finish(&mut hearing_events);
                self.handle_hearing(hearing_events, &mut out);
            }
            ClientEventName::Interrupt => {
                self.hearing.cut();
                self.heard += 1;
                self.continuation = None;
                self.transcribing = None;
                self.silence();
                out.push(CallLiveServerEvent::Interrupted);
                self.record_interrupt(now_ms());
            }
        }
        out
    }

    fn poll(&mut self) -> Vec<CallLiveServerEvent> {
        if self.ended {
            return Vec::new();
        }
        let mut out = Vec::new();
        let mut hearing_events = Vec::new();
        self.hearing.tick(Instant::now(), &mut hearing_events);
        self.handle_hearing(hearing_events, &mut out);
        while let Ok(internal) = self.rx.try_recv() {
            self.handle_internal(internal, &mut out);
        }
        self.maybe_finish_turn(&mut out);
        out
    }

    fn pause(&mut self) {
        if self.ended || self.lost.is_some() {
            return;
        }
        let at = now_ms();
        self.reply.hold(at);
        let clips = if self.hearing.is_speaking() {
            let pcm = self.hearing.cut();
            Some(self.take_speech(pcm))
        } else {
            None
        };
        self.lost = Some(LostState { at, clips });
    }

    fn resume(&mut self) -> Vec<CallLiveServerEvent> {
        let lost = self.lost.take();
        let mut out = Vec::new();
        if self.ready {
            out.push(CallLiveServerEvent::Listening);
        }
        if let Some(lost) = lost {
            let clips = lost.clips.filter(|clips| !clips.is_empty());
            if clips.is_some() {
                self.reply.pause(now_ms());
            }
            self.reply.release();
            if let Some(clips) = clips {
                self.start_understand(clips);
            }
        }
        out
    }

    fn close(&mut self, ending: CallEnding) {
        if self.ended {
            return;
        }
        self.ended = true;
        self.current = None;
        self.reply_active = false;
        self.reply_epoch += 1;
        let lost = ending != CallEnding::Hangup;
        if !lost {
            self.voice.close("hangup", &CallCut::default());
            self.reply.drop_epoch(self.reply_epoch);
        }
        let mid_sentence = self.lost.as_ref().is_some_and(|lost| lost.clips.is_some());
        let ended_at = self
            .lost
            .as_ref()
            .map(|lost| lost.at)
            .unwrap_or_else(now_ms);
        let clips = match self.lost.take() {
            Some(lost) => lost
                .clips
                .or_else(|| self.transcribing.take().map(|item| item.clips)),
            None if self.hearing.is_speaking() => {
                let pcm = self.hearing.cut();
                Some(self.take_speech(pcm))
            }
            None => self.transcribing.take().map(|item| item.clips),
        };
        self.hearing.close();
        let shared = Arc::clone(&self.shared);
        let release = self.release_voice.take();
        let finish = move |shared: &Shared| {
            shared.finish(ended_at, ending);
            if let Some(release) = release {
                release();
            }
        };
        let clips = clips.unwrap_or_default();
        if clips.is_empty() && !lost {
            finish(&shared);
            return;
        }
        let transcriber = Arc::clone(&self.opts.transcriber);
        let hand_over = lost.then(|| HandOver {
            request: self.request("", false, CallAbort::new()),
            responder: Arc::clone(&self.opts.responder),
            sink: Arc::new(SessionSink {
                tx: self.tx.clone(),
                turn: 0,
                abort: CallAbort::new(),
            }),
            owned: self.owned,
            reply: self.reply.clone(),
            epoch: self.reply_epoch,
            mid_sentence,
        });
        tokio::spawn(async move {
            let said = if clips.is_empty() {
                String::new()
            } else {
                hear_last_words(&shared, clips, transcriber).await
            };
            if let Some(hand_over) = hand_over {
                hand_over.run(said).await;
            }
            finish(&shared);
        });
    }
}
