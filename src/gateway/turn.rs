//! The boundary between the HTTP chat routes and the agent turn runtime.
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use kou_protocol::{PushEvent, PushMessageEvent, TodoAttachment};

use super::call::channel::VoiceChannel;
use super::devices::now_ms;
use super::event_store::EventStore;
use crate::session::{SessionError, SessionStore, TranscriptMessage, TranscriptRole};
use crate::storage::StorageError;

/// One user turn handed to the runtime after the gateway has stored the message.
#[derive(Clone)]
pub struct TurnRequest {
    pub session_id: String,
    pub text: String,
    pub user_message_id: i64,
    pub reply_to: Option<i64>,
    pub todo: Option<TodoAttachment>,
    /// True when the turn resumes an earlier user event through `POST /retry`.
    pub retry: bool,
    /// Harness-injected turns carry a name; they wait instead of interrupting and stay out of
    /// the chat's turn-status and progress stream.
    pub name: Option<String>,
    /// State of a turn resumed from its durable checkpoint.
    pub resume: Option<crate::app::turn::TurnResume>,
    /// The call the person opened, when the turn belongs to one.
    pub voice: Option<Arc<VoiceChannel>>,
    pub events: Arc<EventStore>,
    pub sessions: Arc<SessionStore>,
}

impl TurnRequest {
    pub fn source_message(&self) -> Option<String> {
        (self.user_message_id > 0).then(|| format!("push-{}", self.user_message_id))
    }

    /// The person opened a call and this turn is its conversation.
    pub fn opened_by_call(&self) -> bool {
        self.voice
            .as_ref()
            .is_some_and(|voice| voice.opened_by_user())
    }

    pub fn internal(&self) -> bool {
        self.name.is_some()
    }

    /// Emits an event into the permanent store with the next id.
    pub fn emit(&self, event: PushEvent) -> Result<i64, StorageError> {
        self.events.append_new(event)
    }

    /// Emits the assistant's chat bubble for this turn.
    pub fn emit_message(&self, text: impl Into<String>) -> Result<i64, StorageError> {
        self.emit(PushEvent::Message(PushMessageEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(self.session_id.clone()),
            call_id: None,
            text: text.into(),
            reply_to: None,
            buttons: None,
            attachment: None,
            attachments: None,
        }))
    }

    /// Stores the assistant's final answer in the session transcript.
    pub fn append_assistant(&self, text: &str) -> Result<(), SessionError> {
        self.sessions.append_messages(
            &self.session_id,
            &[TranscriptMessage::new(TranscriptRole::Assistant, text)],
        )?;
        Ok(())
    }
}

/// Runs one chat turn. The gateway only stores the user message and delegates the agent work,
/// so tests and the binary can inject any runtime without touching the HTTP contract.
pub trait TurnRunner: Send + Sync {
    fn run<'a>(&'a self, turn: TurnRequest) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

    /// Runs one turn with the cancellation signal the per-session queue owns.
    fn run_with_cancel<'a>(
        &'a self,
        turn: TurnRequest,
        cancel: crate::util::cancel::TurnCancellation,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        let _ = cancel;
        self.run(turn)
    }

    /// Runs one turn and tells whether it finished, for work that is tried again when it did not.
    fn run_reporting<'a>(
        &'a self,
        turn: TurnRequest,
        cancel: crate::util::cancel::TurnCancellation,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async move {
            self.run_with_cancel(turn, cancel.clone()).await;
            if cancel.is_cancelled() {
                return Err(cancel.reason());
            }
            Ok(())
        })
    }

    /// Reloads settings and permissions kept in memory by the runtime; default keeps them.
    fn reload(&self) {}
}

/// Keeps the routes answering while no model runtime is attached: the user message and its
/// event are persisted, and no assistant output is produced.
pub struct NoopTurnRunner;

impl TurnRunner for NoopTurnRunner {
    fn run<'a>(&'a self, _turn: TurnRequest) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async {})
    }
}
