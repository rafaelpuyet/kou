//! Durable checkpoint hooks for a single turn in flight.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::gateway::call::channel::VoiceChannel;
use crate::session::{
    SavedCall, SessionError, TurnCheckpoint, TurnCheckpointStore, TurnDeliveryFlags,
};
use crate::subagents::SUBAGENT_MESSAGE_NAME;

pub trait TurnCheckpointSink: Send + Sync {
    fn start(&self) -> Result<(), SessionError>;
    fn model_call(&self, messages: Vec<Value>) -> Result<(), SessionError>;
    fn tool_start(&self, id: &str, name: &str, input: Value) -> Result<(), SessionError>;
    fn tool_end(
        &self,
        id: &str,
        kind: &str,
        output: Option<Value>,
        error: Option<String>,
    ) -> Result<(), SessionError>;
    fn delivery(&self, flags: TurnDeliveryFlags) -> Result<(), SessionError>;
    fn disarm(&self) -> Result<(), SessionError>;
    fn arm(&self) -> Result<(), SessionError>;
    fn clear(&self) -> Result<(), SessionError>;
    fn keep_for_resume(&self);
}

pub struct StoreCheckpointSink {
    store: Arc<dyn TurnCheckpointStore + Send + Sync>,
    state: Mutex<TurnCheckpoint>,
    started: AtomicBool,
    stopped: AtomicBool,
    armed: AtomicBool,
    voice: Option<Arc<VoiceChannel>>,
}

impl StoreCheckpointSink {
    pub fn new(store: Arc<dyn TurnCheckpointStore + Send + Sync>, state: TurnCheckpoint) -> Self {
        StoreCheckpointSink {
            store,
            state: Mutex::new(state),
            started: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            armed: AtomicBool::new(true),
            voice: None,
        }
    }

    /// Saves whether the turn is in a call, so a restart tells the agent that it was cut.
    pub fn with_voice(mut self, voice: Option<Arc<VoiceChannel>>) -> Self {
        self.voice = voice;
        self
    }

    fn save(&self) -> Result<(), SessionError> {
        if self.stopped.load(Ordering::SeqCst)
            || !self.started.load(Ordering::SeqCst)
            || !self.armed.load(Ordering::SeqCst)
        {
            return Ok(());
        }
        let mut state = self
            .state
            .lock()
            .map(|state| state.clone())
            .unwrap_or_else(|poisoned| poisoned.into_inner().clone());
        if let Some(voice) = &self.voice {
            state.in_call = Some(voice.connected());
        }
        self.store.save(&state)
    }

    fn session_and_turn(&self) -> (String, String) {
        let state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (state.session_id.clone(), state.turn_id.clone())
    }
}

impl TurnCheckpointSink for StoreCheckpointSink {
    fn start(&self) -> Result<(), SessionError> {
        if self.stopped.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.started.store(true, Ordering::SeqCst);
        self.save()
    }

    fn model_call(&self, messages: Vec<Value>) -> Result<(), SessionError> {
        if let Ok(mut state) = self.state.lock() {
            state.messages = Some(messages);
            state.calls.clear();
        }
        self.save()
    }

    fn tool_start(&self, id: &str, name: &str, input: Value) -> Result<(), SessionError> {
        if let Ok(mut state) = self.state.lock() {
            state.calls.push(SavedCall {
                id: id.to_owned(),
                name: name.to_owned(),
                input,
                result: None,
                error: None,
            });
        }
        self.save()
    }

    fn tool_end(
        &self,
        id: &str,
        kind: &str,
        output: Option<Value>,
        error: Option<String>,
    ) -> Result<(), SessionError> {
        if let Ok(mut state) = self.state.lock()
            && let Some(call) = state.calls.iter_mut().find(|call| call.id == id)
        {
            if kind == "tool-error" {
                call.error = Some(error.unwrap_or_else(|| "undefined".to_owned()));
            } else {
                call.result = Some(output.unwrap_or(Value::Null));
            }
        }
        self.save()
    }

    fn delivery(&self, flags: TurnDeliveryFlags) -> Result<(), SessionError> {
        if let Ok(mut state) = self.state.lock() {
            state.delivery = Some(TurnDeliveryFlags {
                used: flags.used,
                silent: flags.silent,
                attempted: flags.attempted,
            });
        }
        self.save()
    }

    fn disarm(&self) -> Result<(), SessionError> {
        if self.stopped.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.armed.store(false, Ordering::SeqCst);
        let (session_id, turn_id) = self.session_and_turn();
        self.store.clear(&session_id, Some(&turn_id))
    }

    fn arm(&self) -> Result<(), SessionError> {
        if self.stopped.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.armed.store(true, Ordering::SeqCst);
        self.save()
    }

    fn clear(&self) -> Result<(), SessionError> {
        self.stopped.store(true, Ordering::SeqCst);
        self.armed.store(false, Ordering::SeqCst);
        let (session_id, turn_id) = self.session_and_turn();
        self.store.clear(&session_id, Some(&turn_id))
    }

    fn keep_for_resume(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.armed.store(false, Ordering::SeqCst);
    }
}

pub fn checkpoint_state(
    turn: &crate::gateway::turn::TurnRequest,
    turn_id: &str,
    subagent: bool,
) -> TurnCheckpoint {
    if subagent {
        let mut state = TurnCheckpoint::new(
            turn_id,
            crate::session::TurnOwner::Subagent,
            turn.session_id.clone(),
            "subagent",
            "me",
            turn_id,
            turn.text.clone(),
        );
        state.user_message_stored = true;
        return state;
    }
    let mut state = TurnCheckpoint::new(
        turn_id,
        crate::session::TurnOwner::Chat,
        turn.session_id.clone(),
        "push",
        "owner",
        format!("push-{}", turn.user_message_id),
        turn.text.clone(),
    );
    if turn.internal() {
        state.id = turn_id.to_owned();
    } else {
        state.message_id = Some(turn.user_message_id);
    }
    state.name = turn.name.clone();
    state.reply_to = turn.reply_to;
    state.user_message_stored = turn.name.as_deref() != Some(SUBAGENT_MESSAGE_NAME);
    state.todo = turn.todo.as_ref().map(|todo| crate::session::TurnTodo {
        id: todo.id.clone(),
        title: todo.title.clone(),
        due: todo.due.clone(),
    });
    state
}
