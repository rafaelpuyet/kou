// Background review queue: one review at a time with coalescing per key.
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use futures_util::FutureExt;
use tokio::sync::Notify;

type Task = Pin<Box<dyn Future<Output = ()> + Send>>;

struct QueueState {
    running: bool,
    pending: Vec<(String, Task)>,
}

fn lock_state(state: &Mutex<QueueState>) -> std::sync::MutexGuard<'_, QueueState> {
    state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone)]
pub struct ReviewQueue {
    state: Arc<Mutex<QueueState>>,
    idle: Arc<Notify>,
}

impl Default for ReviewQueue {
    fn default() -> Self {
        Self::new()
    }
}

impl ReviewQueue {
    pub fn new() -> Self {
        ReviewQueue {
            state: Arc::new(Mutex::new(QueueState {
                running: false,
                pending: Vec::new(),
            })),
            idle: Arc::new(Notify::new()),
        }
    }

    pub fn enqueue<F, Fut>(&self, task: F, key: impl Into<String>)
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let key = key.into();
        let boxed: Task = Box::pin(task());
        {
            let mut state = lock_state(&self.state);
            if state.running {
                if let Some(entry) = state.pending.iter_mut().find(|(name, _)| *name == key) {
                    entry.1 = boxed;
                } else {
                    state.pending.push((key, boxed));
                }
                return;
            }
            state.running = true;
        }
        let state = Arc::clone(&self.state);
        let idle = Arc::clone(&self.idle);
        tokio::spawn(async move {
            let mut current = Some(boxed);
            loop {
                if let Some(task) = current.take() {
                    let _ = AssertUnwindSafe(task).catch_unwind().await;
                }
                let next = {
                    let mut state = lock_state(&state);
                    if state.pending.is_empty() {
                        state.running = false;
                        None
                    } else {
                        Some(state.pending.remove(0).1)
                    }
                };
                match next {
                    Some(task) => current = Some(task),
                    None => {
                        idle.notify_waiters();
                        break;
                    }
                }
            }
        });
    }

    pub async fn drain(&self) {
        loop {
            let notified = self.idle.notified();
            let done = {
                let state = lock_state(&self.state);
                !state.running && state.pending.is_empty()
            };
            if done {
                return;
            }
            notified.await;
        }
    }
}
