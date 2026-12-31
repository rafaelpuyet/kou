//! Ringing an in-app call: one invitation at a time, expiring when no device answers.
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::oneshot;

use super::channel::VoiceChannel;
pub use super::invite_events::{InviteEvent, PublishInvite, invite_push_event};
use super::recording::{end_call_record, start_call_record};
use crate::gateway::devices::now_ms;

const INTERRUPTED: &str = "The call was interrupted.";

#[derive(Debug, Clone, PartialEq)]
pub struct InviteResult {
    pub id: Option<String>,
    pub answered: bool,
    pub reason: Option<String>,
}

#[derive(Clone)]
pub struct InviteIdentity {
    pub id: String,
    pub initiator: String,
    pub initiator_kind: String,
    pub initiator_title: String,
    pub context: Option<String>,
    pub chat_session_id: Option<String>,
    /// The run that placed the call; without one the call opens a run of its own.
    pub owner: Option<Arc<VoiceChannel>>,
}

#[derive(Clone)]
pub struct InviteRequest {
    pub reason: String,
    pub context: Option<String>,
    pub initiator: String,
    pub chat_session_id: Option<String>,
    pub owner: Option<Arc<VoiceChannel>>,
}

impl InviteRequest {
    pub fn new(reason: impl Into<String>, initiator: impl Into<String>) -> Self {
        InviteRequest {
            reason: reason.into(),
            context: None,
            initiator: initiator.into(),
            chat_session_id: None,
            owner: None,
        }
    }

    pub fn with_context(mut self, context: impl Into<String>) -> Self {
        self.context = Some(context.into());
        self
    }

    pub fn with_session(mut self, session_id: impl Into<String>) -> Self {
        self.chat_session_id = Some(session_id.into());
        self
    }
}

struct Ringing {
    identity: InviteIdentity,
    tx: oneshot::Sender<InviteResult>,
}

impl Ringing {
    /// Whoever placed an answered call waits until it ends.
    fn over(self) {
        let _ = self.tx.send(InviteResult {
            id: Some(self.identity.id),
            answered: true,
            reason: None,
        });
    }
}

/// Stops ringing when whoever placed the call no longer waits for it.
struct Placed<'a> {
    invites: &'a CallInvites,
    id: &'a str,
}

impl Drop for Placed<'_> {
    fn drop(&mut self) {
        self.invites.give_up(self.id, INTERRUPTED);
    }
}

#[derive(Default)]
struct InviteState {
    ringing: Option<Ringing>,
    answered: Option<Ringing>,
}

pub struct CallInvites {
    publish: Mutex<PublishInvite>,
    data_dir: Mutex<Option<PathBuf>>,
    timeout_ms: AtomicU64,
    state: Mutex<InviteState>,
}

fn noop_publish() -> PublishInvite {
    Arc::new(|_| {})
}

impl CallInvites {
    pub fn new(publish: PublishInvite, data_dir: Option<PathBuf>, timeout: Duration) -> Self {
        CallInvites {
            publish: Mutex::new(publish),
            data_dir: Mutex::new(data_dir),
            timeout_ms: AtomicU64::new(timeout.as_millis() as u64),
            state: Mutex::new(InviteState::default()),
        }
    }

    pub fn default_invites() -> Self {
        CallInvites::new(noop_publish(), None, Duration::from_millis(30_000))
    }

    pub fn configure(
        &self,
        publish: PublishInvite,
        data_dir: Option<PathBuf>,
        timeout: Option<Duration>,
    ) {
        *self.publish.lock().expect("invite publish") = publish;
        if data_dir.is_some() {
            *self.data_dir.lock().expect("invite data dir") = data_dir;
        }
        if let Some(timeout) = timeout {
            self.timeout_ms
                .store(timeout.as_millis() as u64, Ordering::Relaxed);
        }
    }

    pub fn set_timeout(&self, timeout: Duration) {
        self.timeout_ms
            .store(timeout.as_millis() as u64, Ordering::Relaxed);
    }

    fn publish(&self, event: InviteEvent) {
        let publisher = self.publish.lock().expect("invite publish").clone();
        publisher(event);
    }

    pub async fn request(self: &Arc<Self>, request: InviteRequest) -> InviteResult {
        {
            let state = self.state.lock().expect("invites");
            if state.ringing.is_some() || state.answered.is_some() {
                return InviteResult {
                    id: None,
                    answered: false,
                    reason: Some("There is already an in-app call.".to_owned()),
                };
            }
        }
        let id = super::new_call_id();
        let now = now_ms();
        let timeout_ms = self.timeout_ms.load(Ordering::Relaxed);
        let session_id = request
            .chat_session_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let data_dir = self.data_dir.lock().expect("invite data dir").clone();
        if let Some(dir) = &data_dir {
            let _ = start_call_record(dir, &id, now, &request.initiator);
        }
        let owner = request.owner.as_deref();
        let kind = match owner {
            Some(owner) => owner.kind(),
            None if request.initiator == "agent" => "agent",
            None => "routine",
        }
        .to_owned();
        let title = match owner.and_then(VoiceChannel::title) {
            Some(title) => title.to_owned(),
            None if kind == "agent" => "Kou".to_owned(),
            None => crate::routine::routine_title(&request.initiator, None),
        };
        let context = match (&request.reason, &request.context) {
            (reason, Some(context)) if !context.is_empty() => format!("{reason}\n\n{context}"),
            (reason, _) => reason.clone(),
        };
        let identity = InviteIdentity {
            id: id.clone(),
            initiator: request.initiator.clone(),
            initiator_kind: kind.clone(),
            initiator_title: title.clone(),
            context: Some(context),
            chat_session_id: session_id.clone(),
            owner: request.owner.clone(),
        };
        let (tx, rx) = oneshot::channel();
        {
            let mut state = self.state.lock().expect("invites");
            if state.ringing.is_some() || state.answered.is_some() {
                return InviteResult {
                    id: None,
                    answered: false,
                    reason: Some("There is already an in-app call.".to_owned()),
                };
            }
            state.ringing = Some(Ringing { identity, tx });
        }
        self.publish(InviteEvent::Request {
            call_id: id.clone(),
            reason: request.reason.clone(),
            expires_at: now + timeout_ms as i64,
            initiator: request.initiator.clone(),
            initiator_kind: kind,
            initiator_title: title,
            session_id: session_id.clone(),
        });
        let invites = Arc::clone(self);
        let timer_id = id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
            invites.expire(&timer_id);
        });
        let _placed = Placed {
            invites: self,
            id: &id,
        };
        match rx.await {
            Ok(result) => result,
            Err(_) => InviteResult {
                id: Some(id.clone()),
                answered: false,
                reason: Some(INTERRUPTED.to_owned()),
            },
        }
    }

    fn expire(&self, id: &str) {
        self.give_up(id, "No device answered.");
    }

    fn give_up(&self, id: &str, reason: &str) {
        let taken = {
            let mut state = self.state.lock().expect("invites");
            if state
                .ringing
                .as_ref()
                .is_some_and(|ringing| ringing.identity.id == id)
            {
                state.ringing.take()
            } else {
                None
            }
        };
        let Some(ringing) = taken else {
            return;
        };
        let data_dir = self.data_dir.lock().expect("invite data dir").clone();
        if let Some(dir) = &data_dir {
            let _ = end_call_record(dir, id, now_ms(), 0, None);
        }
        self.publish(InviteEvent::Done {
            call_id: id.to_owned(),
            answered: false,
            session_id: ringing.identity.chat_session_id.clone(),
        });
        let _ = ringing.tx.send(InviteResult {
            id: Some(id.to_owned()),
            answered: false,
            reason: Some(reason.to_owned()),
        });
    }

    pub fn take(&self, id: &str) -> Option<InviteIdentity> {
        let identity = {
            let mut state = self.state.lock().expect("invites");
            let matches = state
                .ringing
                .as_ref()
                .is_some_and(|ringing| ringing.identity.id == id);
            if !matches {
                return None;
            }
            let ringing = state.ringing.take()?;
            let identity = ringing.identity.clone();
            state.answered = Some(ringing);
            identity
        };
        self.publish(InviteEvent::Done {
            call_id: id.to_owned(),
            answered: true,
            session_id: identity.chat_session_id.clone(),
        });
        Some(identity)
    }

    pub fn is_ringing(&self, id: &str) -> bool {
        self.state
            .lock()
            .expect("invites")
            .ringing
            .as_ref()
            .is_some_and(|ringing| ringing.identity.id == id)
    }

    pub fn is_ringing_any(&self) -> bool {
        self.state.lock().expect("invites").ringing.is_some()
    }

    pub fn hang_up(&self, id: &str) {
        let mut state = self.state.lock().expect("invites");
        if state
            .answered
            .as_ref()
            .is_some_and(|answered| answered.identity.id == id)
            && let Some(answered) = state.answered.take()
        {
            answered.over();
        }
    }

    pub fn stop(&self) {
        let taken = {
            let mut state = self.state.lock().expect("invites");
            if let Some(answered) = state.answered.take() {
                answered.over();
            }
            state.ringing.take()
        };
        let Some(ringing) = taken else {
            return;
        };
        let data_dir = self.data_dir.lock().expect("invite data dir").clone();
        if let Some(dir) = &data_dir {
            let _ = end_call_record(dir, &ringing.identity.id, now_ms(), 0, None);
        }
        self.publish(InviteEvent::Done {
            call_id: ringing.identity.id.clone(),
            answered: false,
            session_id: ringing.identity.chat_session_id.clone(),
        });
        let _ = ringing.tx.send(InviteResult {
            id: Some(ringing.identity.id.clone()),
            answered: false,
            reason: Some("The channel shut down.".to_owned()),
        });
    }
}

impl Default for CallInvites {
    fn default() -> Self {
        CallInvites::default_invites()
    }
}
