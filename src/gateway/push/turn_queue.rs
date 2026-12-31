//! Per-session turn scheduling: a new user message cuts the turn in flight and takes its
//! place, while harness-injected work waits its turn.
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{oneshot, watch};

use crate::gateway::call::channel::VoiceChannel;
use crate::gateway::router::GatewayState;
use crate::gateway::turn::{TurnRequest, TurnRunner};
use crate::session::{TurnCheckpointStore, create_turn_checkpoint_store};
use crate::util::cancel::{TurnCancelKind, TurnCancellation};

struct QueuedTurn {
    runner: Arc<dyn TurnRunner>,
    turn: TurnRequest,
    done: Option<oneshot::Sender<Result<(), String>>>,
}

struct ActiveTurn {
    cancel: TurnCancellation,
    done: watch::Receiver<bool>,
    voice: Arc<VoiceChannel>,
}

#[derive(Default)]
struct SessionQueue {
    queue: VecDeque<QueuedTurn>,
    active: Option<ActiveTurn>,
    running: bool,
}

#[derive(Clone, Default)]
pub struct TurnCoordinator {
    sessions: Arc<Mutex<HashMap<String, SessionQueue>>>,
    closed: Arc<AtomicBool>,
}

impl TurnCoordinator {
    pub fn new() -> Self {
        TurnCoordinator::default()
    }

    /// Queues a turn for its session and starts the pump when the session is free.
    pub fn enqueue(
        &self,
        state: Arc<GatewayState>,
        runner: Arc<dyn TurnRunner>,
        turn: TurnRequest,
    ) {
        self.push(state, runner, turn, None);
    }

    /// Queues harness work and waits until its turn ends; an error means it has to be tried again.
    pub async fn schedule(
        &self,
        state: Arc<GatewayState>,
        runner: Arc<dyn TurnRunner>,
        turn: TurnRequest,
    ) -> Result<(), String> {
        let (done, ended) = oneshot::channel();
        self.push(state, runner, turn, Some(done));
        ended
            .await
            .unwrap_or_else(|_| Err("the turn was dropped before it ran".to_owned()))
    }

    fn push(
        &self,
        state: Arc<GatewayState>,
        runner: Arc<dyn TurnRunner>,
        turn: TurnRequest,
        done: Option<oneshot::Sender<Result<(), String>>>,
    ) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        let session = turn.session_id.clone();
        let opens_call = turn.opened_by_call();
        let user_message = turn.name.is_none() || opens_call;
        let mut superseded = false;
        let start = {
            let mut sessions = self.sessions.lock().expect("turn queue");
            let slot = sessions.entry(session.clone()).or_default();
            let queued = QueuedTurn { runner, turn, done };
            if user_message
                && let Some(position) = slot.queue.iter().position(|item| item.turn.name.is_some())
            {
                slot.queue.insert(position, queued);
            } else {
                slot.queue.push_back(queued);
            }
            if user_message
                && let Some(active) = &slot.active
                && (opens_call
                    || !(active.voice.connected() || state.calls.session_in_call(&session)))
            {
                active.cancel.cancel_with_kind(
                    TurnCancelKind::Superseded,
                    "Turn interrupted by a new message",
                );
                superseded = true;
            }
            if slot.running {
                false
            } else {
                slot.running = true;
                true
            }
        };
        if superseded && let Some(data_dir) = state.data_dir.as_deref() {
            let _ = create_turn_checkpoint_store(data_dir).clear(&session, None);
        }
        if start {
            let coordinator = self.clone();
            let runtime = state.push_runtime();
            tokio::spawn(async move {
                coordinator.run_session(state, runtime, session).await;
            });
        }
    }

    async fn run_session(
        &self,
        state: Arc<GatewayState>,
        _runtime: Arc<super::PushRuntime>,
        session: String,
    ) {
        loop {
            // During a call only its own turn runs; the rest waits for it to end.
            let in_call = state.calls.session_in_call(&session);
            let next = {
                let mut sessions = self.sessions.lock().expect("turn queue");
                let Some(slot) = sessions.get_mut(&session) else {
                    return;
                };
                let ready = slot
                    .queue
                    .iter()
                    .position(|item| !in_call || item.turn.opened_by_call());
                match ready.and_then(|position| slot.queue.remove(position)) {
                    Some(item) => Some(item),
                    None if in_call => None,
                    None => {
                        slot.running = false;
                        sessions.remove(&session);
                        return;
                    }
                }
            };
            let Some(mut next) = next else {
                tokio::time::sleep(Duration::from_millis(10)).await;
                continue;
            };
            let cancel = TurnCancellation::new();
            let voice = next
                .turn
                .voice
                .clone()
                .unwrap_or_else(|| VoiceChannel::new("agent", None));
            next.turn.voice = Some(Arc::clone(&voice));
            let (done_tx, done_rx) = watch::channel(false);
            {
                let mut sessions = self.sessions.lock().expect("turn queue");
                if let Some(slot) = sessions.get_mut(&session) {
                    slot.active = Some(ActiveTurn {
                        cancel: cancel.clone(),
                        done: done_rx,
                        voice,
                    });
                }
            }
            let result = next.runner.run_reporting(next.turn, cancel).await;
            {
                let mut sessions = self.sessions.lock().expect("turn queue");
                if let Some(slot) = sessions.get_mut(&session) {
                    slot.active = None;
                }
            }
            let _ = done_tx.send(true);
            if let Some(done) = next.done {
                let _ = done.send(result);
            }
        }
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    /// Stops every turn in flight for shutdown; queued turns never start.
    pub fn abort_in_progress(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let mut sessions = self.sessions.lock().expect("turn queue");
        for slot in sessions.values_mut() {
            slot.queue.clear();
            if let Some(active) = &slot.active {
                active.cancel.cancel_with_kind(
                    TurnCancelKind::Shutdown,
                    "Turn interrupted by server shutdown",
                );
            }
        }
    }

    /// Stops the running turn and drops every queued one for a deleted conversation.
    pub async fn stop_session(&self, state: &Arc<GatewayState>, session: &str) {
        loop {
            let (done, cancel) = {
                let mut sessions = self.sessions.lock().expect("turn queue");
                let Some(slot) = sessions.get_mut(session) else {
                    break;
                };
                slot.queue.clear();
                match &slot.active {
                    Some(active) => (Some(active.done.clone()), Some(active.cancel.clone())),
                    None => {
                        if !slot.running {
                            sessions.remove(session);
                        }
                        (None, None)
                    }
                }
            };
            let Some(done) = done else {
                break;
            };
            if let Some(cancel) = cancel {
                cancel.cancel_with_kind(TurnCancelKind::Deleted, "The conversation was deleted");
            }
            let mut done = done;
            let _ = done.wait_for(|value| *value).await;
        }
        if let Some(data_dir) = state.data_dir.as_deref() {
            let _ = create_turn_checkpoint_store(data_dir).clear(session, None);
        }
    }

    pub fn is_busy(&self, session: &str) -> bool {
        self.sessions
            .lock()
            .expect("turn queue")
            .get(session)
            .is_some_and(|slot| slot.running || !slot.queue.is_empty())
    }

    pub fn queued(&self, session: &str) -> usize {
        self.sessions
            .lock()
            .expect("turn queue")
            .get(session)
            .map(|slot| slot.queue.len())
            .unwrap_or(0)
    }

    pub fn any_busy(&self) -> bool {
        self.sessions
            .lock()
            .expect("turn queue")
            .values()
            .any(|slot| slot.running || !slot.queue.is_empty())
    }
}
