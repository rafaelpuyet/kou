//! The voice of the person inside a run. Speech replaces what the run was doing; hanging up never
//! stops the work, which goes on in the chat.
use std::fmt::Display;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tokio::sync::{Notify, oneshot, watch};

use super::call_mode::{CALL_NOTE_NAME, CallCut, call_ended};
use super::live_types::{BoxFuture, CallAbort, ReplySink};
use crate::util::cancel::{TurnCancelKind, TurnCancellation};

pub const VOICE_NAME: &str = "voice";
const USER: &str = "user";

/// What a turn receives, in order and named by who wrote it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallInput {
    pub name: &'static str,
    pub content: String,
}

/// One turn of a run that a call may join.
pub struct CallStep {
    pub first: bool,
    pub inputs: Vec<CallInput>,
    pub cancel: TurnCancellation,
}

impl CallStep {
    pub fn text(&self) -> String {
        let contents: Vec<&str> = self
            .inputs
            .iter()
            .map(|input| input.content.as_str())
            .collect();
        contents.join("\n\n")
    }
}

pub struct Speech {
    pub text: String,
    /// The text is a note from Kou, not what the person said.
    pub note: bool,
    pub call_id: String,
    pub abort: CallAbort,
    pub sink: Arc<dyn ReplySink>,
}

struct Heard {
    id: u64,
    speech: Speech,
    done: Option<oneshot::Sender<Result<(), String>>>,
}

impl Heard {
    fn finish(&mut self, result: Result<(), String>) {
        if let Some(done) = self.done.take() {
            let _ = done.send(result);
        }
    }
}

#[derive(Default)]
struct State {
    next: u64,
    current: Option<Heard>,
    pending: Option<Heard>,
    turn: Option<TurnCancellation>,
    call_id: Option<String>,
    closed: bool,
    ended: String,
}

pub struct VoiceChannel {
    kind: String,
    title: Option<String>,
    state: Mutex<State>,
    wake: Notify,
    answered: watch::Sender<bool>,
}

impl VoiceChannel {
    /// `kind` tells who would be calling: `routine`, `notification`, `agent` or `user`.
    pub fn new(kind: &str, title: Option<String>) -> Arc<Self> {
        Arc::new(VoiceChannel {
            kind: kind.to_owned(),
            title,
            state: Mutex::default(),
            wake: Notify::new(),
            answered: watch::Sender::new(false),
        })
    }

    pub fn from_user() -> Arc<Self> {
        Self::new(USER, None)
    }

    pub fn kind(&self) -> &str {
        &self.kind
    }

    pub fn title(&self) -> Option<&str> {
        self.title.as_deref()
    }

    /// The person started the call, so the run itself belongs to it.
    pub fn opened_by_user(&self) -> bool {
        self.kind == USER
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn live(&self) -> bool {
        let state = self.lock();
        state.current.is_some() && !state.closed
    }

    pub fn connected(&self) -> bool {
        self.lock().current.is_some()
    }

    pub fn closed(&self) -> bool {
        self.lock().closed
    }

    /// The call ended and the run has not been told yet.
    pub fn ending(&self) -> bool {
        let state = self.lock();
        state.current.is_some() && state.closed
    }

    pub fn call_id(&self) -> Option<String> {
        self.lock().call_id.clone()
    }

    pub async fn wait_for_answer(&self) {
        let mut answered = self.answered.subscribe();
        let _ = answered.wait_for(|answered| *answered).await;
    }

    /// Hands what the person said to the run; the future ends when its reply does.
    pub fn receive(self: &Arc<Self>, speech: Speech) -> BoxFuture<'static, Result<(), String>> {
        let (done, mut ended) = oneshot::channel();
        let abort = speech.abort.clone();
        let mut state = self.lock();
        if state.closed {
            return Box::pin(async { Ok(()) });
        }
        state.next += 1;
        let id = state.next;
        let heard = Heard {
            id,
            speech,
            done: Some(done),
        };
        if state.current.is_none() {
            state.call_id = Some(heard.speech.call_id.clone());
            state.current = Some(heard);
        } else if let Some(mut replaced) = state.pending.replace(heard) {
            replaced.finish(Ok(()));
        }
        drop(state);
        self.answered.send_replace(true);
        self.wake.notify_one();
        let channel = Arc::clone(self);
        Box::pin(async move {
            tokio::select! {
                result = &mut ended => return result.unwrap_or(Ok(())),
                _ = abort.cancelled() => channel.interrupt(id),
            }
            ended.await.unwrap_or(Ok(()))
        })
    }

    fn interrupt(&self, id: u64) {
        let state = self.lock();
        if !state.closed
            && state.current.as_ref().is_some_and(|heard| heard.id == id)
            && let Some(turn) = &state.turn
        {
            interrupted(turn);
        }
    }

    fn sink(&self) -> Option<Arc<dyn ReplySink>> {
        let state = self.lock();
        let current = state.current.as_ref().filter(|_| !state.closed)?;
        Some(Arc::clone(&current.speech.sink))
    }

    pub fn speak(&self, text: &str) {
        if let Some(sink) = self.sink() {
            sink.message(text);
        }
    }

    pub fn progress(&self, tool: &str, detail: &str) {
        if let Some(sink) = self.sink() {
            sink.tool(tool, detail);
        }
    }

    pub fn close(&self, how: &str, cut: &CallCut) {
        let mut state = self.lock();
        if !state.closed {
            state.ended = call_ended(how, cut);
        }
        state.closed = true;
        if state.turn.is_none()
            && let Some(current) = &mut state.current
        {
            current.finish(Ok(()));
        }
        drop(state);
        self.wake.notify_one();
    }

    /// The run is over: nobody listens to this channel any more.
    pub fn finish(&self, result: Result<(), String>) {
        let mut state = self.lock();
        let State {
            current, pending, ..
        } = &mut *state;
        for heard in [current, pending].into_iter().flatten() {
            heard.finish(result.clone());
        }
        drop(state);
        self.close("hangup", &CallCut::default());
    }

    /// Runs `turn` for the text that opens the run and again for everything said in a call that
    /// joins it, until the work ends in the chat.
    pub async fn drive<R, E, F, Fut>(
        &self,
        opening: &str,
        cancel: &TurnCancellation,
        waiting: &(dyn Fn(bool) + Send + Sync),
        cancelled: impl Fn() -> E,
        mut turn: F,
    ) -> Result<R, E>
    where
        E: Display,
        F: FnMut(CallStep) -> Fut,
        Fut: Future<Output = Result<R, E>>,
    {
        let mut run = Driven {
            channel: self,
            failure: None,
        };
        let mut inputs = vec![CallInput {
            name: VOICE_NAME,
            content: opening.to_owned(),
        }];
        let mut first = true;
        loop {
            if cancel.is_cancelled() {
                return Err(cancelled());
            }
            let step_cancel = TurnCancellation::new();
            let last = self.begin_step(&mut inputs, &step_cancel);
            let step = CallStep {
                first,
                inputs: std::mem::take(&mut inputs),
                cancel: step_cancel.clone(),
            };
            let result = {
                let work = turn(step);
                tokio::pin!(work);
                tokio::select! {
                    biased;
                    result = &mut work => result,
                    _ = cancel.cancelled() => {
                        step_cancel.follow(cancel);
                        work.await
                    }
                }
            };
            match result {
                Ok(result) if last || !self.connected() => return Ok(result),
                Err(error) if cancel.is_cancelled() || !step_cancel.is_cancelled() => {
                    run.failure = Some(error.to_string());
                    return Err(error);
                }
                _ => {}
            }
            first = false;
            self.wait_for_more(cancel, waiting).await;
            inputs = vec![self.next_input()];
        }
    }

    fn begin_step(&self, inputs: &mut Vec<CallInput>, cancel: &TurnCancellation) -> bool {
        let mut state = self.lock();
        if state.closed
            && let Some(mut current) = state.current.take()
        {
            current.finish(Ok(()));
            inputs.push(CallInput {
                name: CALL_NOTE_NAME,
                content: state.ended.clone(),
            });
        }
        if state
            .current
            .as_ref()
            .is_some_and(|heard| heard.speech.abort.is_aborted())
        {
            interrupted(cancel);
        }
        state.turn = Some(cancel.clone());
        state.closed
    }

    async fn wait_for_more(
        &self,
        cancel: &TurnCancellation,
        waiting: &(dyn Fn(bool) + Send + Sync),
    ) {
        let ready = || {
            let mut state = self.lock();
            if let Some(current) = &mut state.current {
                current.finish(Ok(()));
            }
            state.pending.is_some() || state.closed || cancel.is_cancelled()
        };
        if ready() {
            return;
        }
        waiting(true);
        while !ready() {
            tokio::select! {
                _ = self.wake.notified() => {}
                _ = cancel.cancelled() => {}
            }
        }
        waiting(false);
    }

    fn next_input(&self) -> CallInput {
        let mut state = self.lock();
        state.current = state.pending.take();
        match &state.current {
            Some(heard) => CallInput {
                name: if heard.speech.note {
                    CALL_NOTE_NAME
                } else {
                    VOICE_NAME
                },
                content: heard.speech.text.clone(),
            },
            None => CallInput {
                name: CALL_NOTE_NAME,
                content: state.ended.clone(),
            },
        }
    }
}

fn interrupted(turn: &TurnCancellation) {
    turn.cancel_with_kind(TurnCancelKind::Superseded, "interrupted by the person");
}

/// Whatever way the run ends, nobody keeps waiting for its voice.
struct Driven<'a> {
    channel: &'a VoiceChannel,
    failure: Option<String>,
}

impl Drop for Driven<'_> {
    fn drop(&mut self) {
        self.channel.finish(self.failure.take().map_or(Ok(()), Err));
    }
}
