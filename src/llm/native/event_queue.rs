//! What a client has said and the harness has not read yet, one model call after another.
use std::collections::VecDeque;
use std::sync::Mutex;

use futures_util::stream;
use tokio::sync::Notify;

use super::client::{NativeEvent, boxed_stream};
use crate::llm::stream::StreamError;

struct Inner {
    queue: VecDeque<Result<NativeEvent, StreamError>>,
    failure: Option<StreamError>,
    block: Option<(bool, String)>,
    closed: bool,
    dropped: u64,
}

pub struct EventQueue {
    inner: Mutex<Inner>,
    wake: Notify,
}

impl Default for EventQueue {
    fn default() -> Self {
        EventQueue::new()
    }
}

enum Next {
    Event(NativeEvent),
    Error(StreamError),
    End,
}

impl EventQueue {
    pub fn new() -> Self {
        EventQueue {
            inner: Mutex::new(Inner {
                queue: VecDeque::new(),
                failure: None,
                block: None,
                closed: false,
                dropped: 0,
            }),
            wake: Notify::new(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn push(&self, event: NativeEvent) {
        let mut inner = self.lock();
        if matches!(event, NativeEvent::Finish { .. }) {
            inner.block = None;
        }
        inner.queue.push_back(Ok(event));
        drop(inner);
        self.wake.notify_waiters();
    }

    pub fn push_error(&self, error: StreamError) {
        let mut inner = self.lock();
        if inner.failure.is_none() {
            inner.failure = Some(error);
        }
        let error = inner.failure.clone().expect("failure");
        inner.queue.push_back(Err(error));
        drop(inner);
        self.wake.notify_waiters();
    }

    /// The first failure explains the rest.
    pub fn fail(&self, error: StreamError) {
        let mut inner = self.lock();
        if inner.failure.is_none() {
            inner.failure = Some(error);
        }
        drop(inner);
        self.wake.notify_waiters();
    }

    /// Separate messages of one call stay apart.
    pub fn write(&self, reasoning: bool, id: &str, delta: &str) {
        if delta.is_empty() {
            return;
        }
        let gap = {
            let mut inner = self.lock();
            let gap = inner
                .block
                .as_ref()
                .is_some_and(|(was_reasoning, was_id)| *was_reasoning == reasoning && was_id != id);
            inner.block = Some((reasoning, id.to_owned()));
            gap
        };
        let delta = if gap {
            format!("\n\n{delta}")
        } else {
            delta.to_owned()
        };
        self.push(if reasoning {
            NativeEvent::Reasoning(delta)
        } else {
            NativeEvent::Text(delta)
        });
    }

    async fn next(&self, dropped: u64) -> Next {
        loop {
            let notified = self.wake.notified();
            {
                let mut inner = self.lock();
                if inner.closed || inner.dropped != dropped {
                    return Next::End;
                }
                if let Some(item) = inner.queue.pop_front() {
                    return match item {
                        Ok(event) => Next::Event(event),
                        Err(error) => Next::Error(error),
                    };
                }
                if let Some(error) = &inner.failure {
                    return Next::Error(error.clone());
                }
            }
            notified.await;
        }
    }

    pub fn read(&self) -> futures_util::stream::BoxStream<'_, Result<NativeEvent, StreamError>> {
        let start_dropped = self.lock().dropped;
        let state = std::sync::Arc::new(std::sync::Mutex::new((start_dropped, false)));
        let queue = self;
        let stream = stream::unfold(state, move |state| async move {
            let dropped = {
                let guard = state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.1 {
                    return None;
                }
                guard.0
            };
            match queue.next(dropped).await {
                Next::Event(event) => {
                    let finished = matches!(event, NativeEvent::Finish { .. });
                    if finished && let Ok(mut guard) = state.lock() {
                        guard.1 = true;
                    }
                    Some((Ok(event), state))
                }
                Next::Error(error) => {
                    if let Ok(mut guard) = state.lock() {
                        guard.1 = true;
                    }
                    Some((Err(error), state))
                }
                Next::End => None,
            }
        });
        boxed_stream(stream)
    }

    /// Forgets what was said, and ends who was reading it.
    pub fn drop_events(&self) {
        let mut inner = self.lock();
        inner.queue.clear();
        inner.block = None;
        inner.dropped += 1;
        drop(inner);
        self.wake.notify_waiters();
    }

    pub fn close(&self) {
        let mut inner = self.lock();
        inner.closed = true;
        drop(inner);
        self.wake.notify_waiters();
    }
}
