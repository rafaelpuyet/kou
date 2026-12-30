//! The open call: one call at a time, its resume window and what `/call/status` reports.
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use kou_protocol::common::SaidRole;
use kou_protocol::{CallEnding, CallLiveServerEvent, CallTurn, ClientEventName, ToolRole};

use super::OnScreen;
use super::invites::{CallInvites, InviteIdentity};
use super::{CallInfo, CallPipeline, CallSession};
use crate::gateway::push::PushRuntime;

/// How long a resumable call waits for its device to come back.
pub const CALL_RETURN_MS: u64 = 30_000;
/// A device that stops sending audio or heartbeats for this long is treated as gone.
const SILENT_MS: u64 = 2_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallStatus {
    pub available: bool,
    pub busy: bool,
    pub ringing: bool,
    pub call_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisconnectOutcome {
    Closed,
    Waiting,
    Ignored,
}

pub struct Connection {
    pub call_id: String,
    pub generation: u64,
    pub resumable: bool,
    pub voice_ready: bool,
    pub turns: Option<Vec<CallTurn>>,
    pub events: Vec<CallLiveServerEvent>,
}

struct ActiveCall {
    id: String,
    device: String,
    session_id: Option<String>,
    resumable: bool,
    voice_ready: bool,
    connection: Option<u64>,
    waiting_generation: Option<u64>,
    last_heard: Instant,
    turns: Vec<CallTurn>,
    session: Box<dyn CallSession>,
}

impl ActiveCall {
    fn fresh(&self) -> bool {
        self.connection.is_some() && self.last_heard.elapsed() < Duration::from_millis(SILENT_MS)
    }
}

pub type CallOpenHook = Arc<dyn Fn(&str, Option<&str>) + Send + Sync>;

pub struct CallRegistry {
    active: Mutex<Option<ActiveCall>>,
    next_generation: AtomicU64,
    push: OnceLock<Arc<PushRuntime>>,
    invites: Arc<CallInvites>,
    on_open: Mutex<Option<CallOpenHook>>,
}

impl Default for CallRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl CallRegistry {
    pub fn new() -> Self {
        CallRegistry {
            active: Mutex::new(None),
            next_generation: AtomicU64::new(1),
            push: OnceLock::new(),
            invites: Arc::new(CallInvites::default_invites()),
            on_open: Mutex::new(None),
        }
    }

    pub fn set_on_open(&self, hook: CallOpenHook) {
        *self.on_open.lock().expect("call open hook") = Some(hook);
    }

    /// Ringing in-app invitations sharing this registry's lifetime.
    pub fn invites(&self) -> &Arc<CallInvites> {
        &self.invites
    }

    pub fn take_invite(&self, id: &str) -> Option<InviteIdentity> {
        self.invites.take(id)
    }

    pub fn hang_up_invite(&self, id: &str) {
        self.invites.hang_up(id);
    }

    /// The per-instance push runtime that shares this registry's lifetime.
    pub fn push_runtime(&self) -> Arc<PushRuntime> {
        self.push
            .get_or_init(|| Arc::new(PushRuntime::new()))
            .clone()
    }

    /// Whether a call currently holds this chat session; messages wait for it to end.
    pub fn session_in_call(&self, session: &str) -> bool {
        self.lock()
            .as_ref()
            .is_some_and(|call| call.session_id.as_deref() == Some(session))
    }

    pub fn call_in(&self, session: &str) -> Option<String> {
        self.lock()
            .as_ref()
            .filter(|call| call.session_id.as_deref() == Some(session))
            .map(|call| call.id.clone())
    }

    /// Says aloud that something on the screen needs the person.
    pub fn announce(&self, session: &str, kind: OnScreen) {
        if let Some(call) = self
            .lock()
            .as_mut()
            .filter(|call| call.session_id.as_deref() == Some(session))
        {
            call.session.announce(kind);
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<ActiveCall>> {
        self.active.lock().expect("call registry")
    }

    fn next_generation(&self) -> u64 {
        self.next_generation.fetch_add(1, Ordering::Relaxed)
    }

    pub fn busy(&self, device: &str) -> bool {
        let active = self.lock();
        active
            .as_ref()
            .is_some_and(|call| call.device != device || call.fresh())
    }

    pub fn status(&self, device: &str) -> CallStatus {
        let active = self.lock();
        let busy = active
            .as_ref()
            .is_some_and(|call| call.device != device || call.fresh());
        let call_id = active
            .as_ref()
            .filter(|call| call.device == device)
            .map(|call| call.id.clone());
        CallStatus {
            available: !busy,
            busy,
            ringing: self.invites.is_ringing_any(),
            call_id,
        }
    }

    pub fn can_resume(&self, id: &str, device: &str) -> bool {
        let active = self.lock();
        active
            .as_ref()
            .is_some_and(|call| call.id == id && call.device == device)
    }

    pub fn begin(
        &self,
        pipeline: &dyn CallPipeline,
        info: CallInfo,
        resumable: bool,
    ) -> Option<Connection> {
        self.begin_with(pipeline, info, resumable, None)
    }

    pub fn begin_invited(
        &self,
        pipeline: &dyn CallPipeline,
        info: CallInfo,
        resumable: bool,
        invite: &InviteIdentity,
    ) -> Option<Connection> {
        self.begin_with(pipeline, info, resumable, Some(invite))
    }

    fn begin_with(
        &self,
        pipeline: &dyn CallPipeline,
        info: CallInfo,
        resumable: bool,
        invite: Option<&InviteIdentity>,
    ) -> Option<Connection> {
        let mut guard = self.lock();
        let mut previous = None;
        if let Some(current) = guard.as_ref() {
            if current.device != info.device || current.fresh() {
                return None;
            }
            previous = guard.take();
        }
        let generation = self.next_generation();
        let call_id = info.id.clone();
        let session_id = info.session_id.clone();
        let mut session = match invite {
            Some(invite) => pipeline.open_invited(&info, invite),
            None => pipeline.open(&info),
        };
        let events = session.start();
        let voice_ready = pipeline.voice_ready();
        *guard = Some(ActiveCall {
            id: info.id.clone(),
            device: info.device,
            session_id: info.session_id,
            resumable,
            voice_ready,
            connection: Some(generation),
            waiting_generation: None,
            last_heard: Instant::now(),
            turns: Vec::new(),
            session,
        });
        drop(guard);
        if let Some(mut old) = previous {
            old.session.close(CallEnding::Interrupted);
            self.invites.hang_up(&old.id);
        }
        let hook = self.on_open.lock().expect("call open hook").clone();
        if let Some(hook) = hook {
            hook(&call_id, session_id.as_deref());
        }
        Some(Connection {
            call_id: info.id,
            generation,
            resumable,
            voice_ready,
            turns: None,
            events,
        })
    }

    pub fn resume(&self, id: &str, device: &str) -> Option<Connection> {
        let mut guard = self.lock();
        let active = guard.as_mut()?;
        if active.id != id || active.device != device {
            return None;
        }
        let generation = self.next_generation();
        active.connection = Some(generation);
        active.waiting_generation = None;
        active.last_heard = Instant::now();
        let turns = Some(active.turns.clone());
        let events = active.session.resume();
        Some(Connection {
            call_id: active.id.clone(),
            generation,
            resumable: active.resumable,
            voice_ready: active.voice_ready,
            turns,
            events,
        })
    }

    pub fn audio(&self, id: &str, generation: u64, pcm: &[u8]) -> Option<Vec<CallLiveServerEvent>> {
        let mut guard = self.lock();
        let active = guard.as_mut()?;
        if active.id != id || active.connection != Some(generation) {
            return None;
        }
        active.last_heard = Instant::now();
        let events = active.session.audio(pcm);
        record_turns(&mut active.turns, &events);
        Some(events)
    }

    pub fn client_event(
        &self,
        id: &str,
        generation: u64,
        event: ClientEventName,
    ) -> Option<Vec<CallLiveServerEvent>> {
        let mut guard = self.lock();
        let active = guard.as_mut()?;
        if active.id != id || active.connection != Some(generation) {
            return None;
        }
        active.last_heard = Instant::now();
        let events = active.session.client_event(event);
        record_turns(&mut active.turns, &events);
        Some(events)
    }

    pub fn poll(&self, id: &str, generation: u64) -> Option<Vec<CallLiveServerEvent>> {
        let mut guard = self.lock();
        let active = guard.as_mut()?;
        if active.id != id || active.connection != Some(generation) {
            return None;
        }
        let events = active.session.poll();
        active.voice_ready |= events.contains(&CallLiveServerEvent::VoiceReady);
        record_turns(&mut active.turns, &events);
        Some(events)
    }

    pub fn touch(&self, id: &str, generation: u64) -> bool {
        let mut guard = self.lock();
        match guard.as_mut() {
            Some(active) if active.id == id && active.connection == Some(generation) => {
                active.last_heard = Instant::now();
                true
            }
            _ => false,
        }
    }

    pub fn is_current(&self, id: &str, generation: u64) -> bool {
        let active = self.lock();
        active
            .as_ref()
            .is_some_and(|call| call.id == id && call.connection == Some(generation))
    }

    pub fn disconnect(&self, id: &str, generation: u64, code: u16) -> DisconnectOutcome {
        let mut guard = self.lock();
        let matches = guard
            .as_ref()
            .is_some_and(|active| active.id == id && active.connection == Some(generation));
        if !matches {
            return DisconnectOutcome::Ignored;
        }
        let hangup = matches!(code, 1000 | 1001 | 1005);
        let resumable = guard.as_ref().is_some_and(|active| active.resumable);
        if hangup || !resumable {
            let closed = guard.take();
            drop(guard);
            if let Some(mut call) = closed {
                call.session.close(if hangup {
                    CallEnding::Hangup
                } else {
                    CallEnding::Interrupted
                });
                self.invites.hang_up(&call.id);
            }
            return DisconnectOutcome::Closed;
        }
        if let Some(active) = guard.as_mut() {
            active.connection = None;
            active.waiting_generation = Some(generation);
            active.session.pause();
        }
        DisconnectOutcome::Waiting
    }

    pub fn expire(&self, id: &str, generation: u64) {
        let mut guard = self.lock();
        let expired = guard.as_ref().is_some_and(|active| {
            active.id == id
                && active.connection.is_none()
                && active.waiting_generation == Some(generation)
        });
        let closed = if expired { guard.take() } else { None };
        drop(guard);
        if let Some(mut call) = closed {
            call.session.close(CallEnding::Interrupted);
            self.invites.hang_up(id);
        }
    }
}

fn record_turns(turns: &mut Vec<CallTurn>, events: &[CallLiveServerEvent]) {
    for event in events {
        match event {
            CallLiveServerEvent::Transcript { text, at } => turns.push(CallTurn::Said {
                role: SaidRole::User,
                text: text.clone(),
                at: *at,
            }),
            CallLiveServerEvent::Message { text, at, .. } => turns.push(CallTurn::Said {
                role: SaidRole::Assistant,
                text: text.clone(),
                at: *at,
            }),
            CallLiveServerEvent::Tool { tool, detail, at } => turns.push(CallTurn::Tool {
                role: ToolRole::Tool,
                text: String::new(),
                tool: tool.clone(),
                detail: detail.clone(),
                at: *at,
            }),
            _ => {}
        }
    }
}
