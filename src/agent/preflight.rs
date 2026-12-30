// Turn preflight helpers and the one-at-a-time background compaction tracker.
use std::collections::HashMap;
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::FutureExt;

use crate::session::{TranscriptMessage, TranscriptRole};

struct Job {
    done: Option<tokio::task::JoinHandle<()>>,
    cancelled: Arc<AtomicBool>,
}

fn lock_jobs(
    jobs: &Mutex<HashMap<String, Job>>,
) -> std::sync::MutexGuard<'_, HashMap<String, Job>> {
    jobs.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Tracks one background compaction per agent id and exposes cancellation and draining.
#[derive(Default)]
pub struct BackgroundCompactions {
    jobs: Arc<Mutex<HashMap<String, Job>>>,
}

impl BackgroundCompactions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_pending(&self, agent_id: &str) -> bool {
        lock_jobs(&self.jobs).contains_key(agent_id)
    }

    pub fn start<F, Fut>(&self, agent_id: &str, compact: F)
    where
        F: FnOnce(Arc<AtomicBool>) -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut jobs = lock_jobs(&self.jobs);
            if jobs.contains_key(agent_id) {
                return;
            }
            jobs.insert(
                agent_id.to_owned(),
                Job {
                    done: None,
                    cancelled: Arc::clone(&cancelled),
                },
            );
        }
        let jobs = Arc::clone(&self.jobs);
        let id = agent_id.to_owned();
        let flag = Arc::clone(&cancelled);
        let handle = tokio::spawn(async move {
            tokio::task::yield_now().await;
            let _ = AssertUnwindSafe(compact(flag)).catch_unwind().await;
            lock_jobs(&jobs).remove(&id);
        });
        if let Some(job) = lock_jobs(&self.jobs).get_mut(agent_id) {
            job.done = Some(handle);
        }
    }

    /// Runs a job immediately and returns its result while keeping it visible to `drain`.
    pub async fn run<T, F, Fut>(&self, agent_id: &str, compact: F) -> T
    where
        T: Send + 'static,
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = T> + Send + 'static,
    {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut jobs = lock_jobs(&self.jobs);
            jobs.insert(
                agent_id.to_owned(),
                Job {
                    done: None,
                    cancelled,
                },
            );
        }
        let jobs = Arc::clone(&self.jobs);
        let id = agent_id.to_owned();
        let handle = tokio::spawn(async move {
            let result = compact().await;
            let _ = sender.send(result);
            lock_jobs(&jobs).remove(&id);
        });
        if let Some(job) = lock_jobs(&self.jobs).get_mut(agent_id) {
            job.done = Some(handle);
        }
        receiver.await.expect("background compaction task")
    }

    pub fn cancel(&self, agent_id: &str) {
        if let Some(job) = lock_jobs(&self.jobs).get(agent_id) {
            job.cancelled.store(true, Ordering::SeqCst);
        }
    }

    pub fn cancel_all(&self) {
        let flags: Vec<Arc<AtomicBool>> = lock_jobs(&self.jobs)
            .values()
            .map(|job| Arc::clone(&job.cancelled))
            .collect();
        for flag in flags {
            flag.store(true, Ordering::SeqCst);
        }
    }

    pub async fn drain(&self) {
        loop {
            let handles: Vec<tokio::task::JoinHandle<()>> = {
                let mut jobs = lock_jobs(&self.jobs);
                let ready: Vec<String> = jobs
                    .iter()
                    .filter(|(_, job)| job.done.is_some())
                    .map(|(id, _)| id.clone())
                    .collect();
                let handles = ready
                    .into_iter()
                    .filter_map(|id| jobs.remove(&id).and_then(|job| job.done))
                    .collect::<Vec<_>>();
                if handles.is_empty() && jobs.is_empty() {
                    break;
                }
                handles
            };
            if handles.is_empty() {
                tokio::task::yield_now().await;
                continue;
            }
            for handle in handles {
                let _ = handle.await;
            }
        }
    }
}

/// Only the pending window is estimated: it is exactly what the turn sends.
pub fn preflight_messages(
    cursor: i64,
    messages: &[TranscriptMessage],
    new_text: &str,
) -> Vec<TranscriptMessage> {
    let from = cursor.max(0) as usize;
    let mut out: Vec<TranscriptMessage> = messages.iter().skip(from).cloned().collect();
    let text = new_text.trim();
    if !text.is_empty() {
        out.push(TranscriptMessage::new(TranscriptRole::User, text));
    }
    out
}

/// The summary joins the system prompt estimate as a trailing block.
pub fn system_with_summary(system: &str, summary: &str) -> String {
    let summary = summary.trim();
    if summary.is_empty() {
        system.to_owned()
    } else {
        format!("{system}\n\n{summary}")
    }
}
