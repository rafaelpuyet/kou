use super::backend::CdpControl;
use super::handoff_ids::{now_ms, random_id};
use super::handoff_view::HandoffSocket;
use super::session::BrowserSession;
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{oneshot, watch};
pub const HANDOFF_CONNECT_TIMEOUT_MS: u64 = 5 * 60_000;
pub const HANDOFF_MAX_WORDS: usize = 5;
const MAX_MESSAGE_CHARS: usize = 500;
/// Counts whitespace-separated words in a handoff instruction.
pub fn handoff_word_count(message: &str) -> usize {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        0
    } else {
        trimmed.split_whitespace().count()
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HandoffOutcome {
    Confirmed,
    NoConnection,
    Cancelled,
    NoPerson,
    Busy,
}

impl HandoffOutcome {
    pub fn status(&self) -> &'static str {
        match self {
            Self::Confirmed => "confirmed",
            Self::NoConnection => "no-connection",
            Self::Cancelled => "cancelled",
            Self::NoPerson => "no-person",
            Self::Busy => "busy",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandoffCloseStatus {
    Confirmed,
    Expired,
    Cancelled,
}

impl HandoffCloseStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Confirmed => "confirmed",
            Self::Expired => "expired",
            Self::Cancelled => "cancelled",
        }
    }
}

/// The push channel publishes the card/notification in the chat that asked, and closes it there.
pub trait BrowserHandoffPublisher: Send + Sync {
    fn open(&self, handoff_id: &str, message: &str, expires_at: i64, session_id: &str) -> i64;
    fn close(&self, handoff_id: &str, status: HandoffCloseStatus, session_id: &str);
}

/// Dependency-free abort channel for a pending handoff request.
#[derive(Clone)]
pub struct AbortSignal {
    rx: watch::Receiver<bool>,
}

pub struct AbortController {
    tx: watch::Sender<bool>,
}

impl AbortController {
    pub fn new() -> (Self, AbortSignal) {
        let (tx, rx) = watch::channel(false);
        (AbortController { tx }, AbortSignal { rx })
    }

    pub fn abort(&self) {
        let _ = self.tx.send(true);
    }
}

impl Default for AbortController {
    fn default() -> Self {
        let (controller, _) = Self::new();
        controller
    }
}

impl AbortSignal {
    pub fn is_aborted(&self) -> bool {
        *self.rx.borrow()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PendingState {
    Waiting,
    Connected,
}

pub(super) struct PendingHandoff {
    pub(super) id: String,
    pub(super) message: String,
    pub(super) run_key: String,
    pub(super) target_session_id: String,
    pub(super) state: PendingState,
    pub(super) expires_at: i64,
    pub(super) generation: u64,
    pub(super) viewer: Option<Arc<dyn HandoffSocket>>,
    pub(super) control: Option<Arc<dyn CdpControl>>,
    pub(super) resolve: Option<oneshot::Sender<HandoffOutcome>>,
}

pub(super) struct HubInner {
    pub(super) browser: Arc<BrowserSession>,
    pub(super) timeout_ms: u64,
    pub(super) publisher: Mutex<Option<Arc<dyn BrowserHandoffPublisher>>>,
    pub(super) pending: Mutex<Option<PendingHandoff>>,
}

/// One person-facing browser takeover at a time. The page stays headless; a viewer connects
/// over `/browser/live`, receives JPEG frames and sends pointer/keyboard input through CDP.
#[derive(Clone)]
pub struct BrowserHandoffHub {
    pub(super) inner: Arc<HubInner>,
}

pub(super) fn lock_pending(hub: &HubInner) -> std::sync::MutexGuard<'_, Option<PendingHandoff>> {
    hub.pending
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(super) fn same_socket(a: &Arc<dyn HandoffSocket>, b: &Arc<dyn HandoffSocket>) -> bool {
    std::ptr::eq(Arc::as_ptr(a), Arc::as_ptr(b))
}

impl BrowserHandoffHub {
    pub fn new(browser: Arc<BrowserSession>, timeout_ms: Option<u64>) -> Self {
        BrowserHandoffHub {
            inner: Arc::new(HubInner {
                browser,
                timeout_ms: timeout_ms.unwrap_or(HANDOFF_CONNECT_TIMEOUT_MS),
                publisher: Mutex::new(None),
                pending: Mutex::new(None),
            }),
        }
    }

    pub fn set_publisher(&self, publisher: Arc<dyn BrowserHandoffPublisher>) {
        *self
            .inner
            .publisher
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(publisher);
    }

    pub fn active(&self) -> bool {
        lock_pending(&self.inner).is_some()
    }

    pub(super) fn reject(viewer: &Arc<dyn HandoffSocket>, message: &str, code: u16) {
        viewer.send_json(&json!({"type": "error", "message": message}));
        viewer.close(Some(code));
    }

    pub async fn request(
        &self,
        message: &str,
        run_key: &str,
        signal: Option<&AbortSignal>,
        target_session_id: Option<&str>,
    ) -> Result<HandoffOutcome, String> {
        let body: String = message.trim().chars().take(MAX_MESSAGE_CHARS).collect();
        let has_publisher = self
            .inner
            .publisher
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_some();
        if body.is_empty() || !has_publisher {
            return Ok(HandoffOutcome::NoPerson);
        }
        if handoff_word_count(&body) > HANDOFF_MAX_WORDS {
            return Err(format!(
                "browser 'handoff' message must be {} words or fewer",
                HANDOFF_MAX_WORDS
            ));
        }
        let target = target_session_id.unwrap_or("").trim();
        let session_id = if target.is_empty() {
            run_key.to_owned()
        } else {
            target.to_owned()
        };
        let id = random_id();
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = lock_pending(&self.inner);
            if guard.is_some() {
                return Ok(HandoffOutcome::Busy);
            }
            if signal.map(|signal| signal.is_aborted()).unwrap_or(false) {
                return Ok(HandoffOutcome::Cancelled);
            }
            *guard = Some(PendingHandoff {
                id: id.clone(),
                message: body.clone(),
                run_key: run_key.to_owned(),
                target_session_id: session_id.clone(),
                state: PendingState::Waiting,
                expires_at: now_ms() + self.inner.timeout_ms as i64,
                generation: 0,
                viewer: None,
                control: None,
                resolve: Some(tx),
            });
        }
        self.arm_timer(&id);
        let expires_at = {
            let guard = lock_pending(&self.inner);
            guard
                .as_ref()
                .filter(|entry| entry.id == id)
                .map(|entry| entry.expires_at)
                .unwrap_or_else(|| now_ms() + self.inner.timeout_ms as i64)
        };
        let publisher = self
            .inner
            .publisher
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(publisher) = publisher {
            publisher.open(&id, &body, expires_at, &session_id);
        }
        if let Some(signal) = signal {
            let mut receiver = signal.rx.clone();
            if *receiver.borrow() {
                self.finish(
                    &id,
                    None,
                    HandoffOutcome::Cancelled,
                    HandoffCloseStatus::Cancelled,
                )
                .await;
            } else {
                let hub = self.clone();
                let watch_id = id.clone();
                tokio::spawn(async move {
                    loop {
                        if *receiver.borrow() {
                            hub.finish(
                                &watch_id,
                                None,
                                HandoffOutcome::Cancelled,
                                HandoffCloseStatus::Cancelled,
                            )
                            .await;
                            break;
                        }
                        if receiver.changed().await.is_err() {
                            break;
                        }
                    }
                });
            }
        }
        Ok(rx.await.unwrap_or(HandoffOutcome::Cancelled))
    }

    pub(super) fn arm_timer(&self, id: &str) {
        let (generation, timeout_ms) = {
            let mut guard = lock_pending(&self.inner);
            let Some(entry) = guard.as_mut() else {
                return;
            };
            if entry.id != id {
                return;
            }
            entry.generation += 1;
            entry.expires_at = now_ms() + self.inner.timeout_ms as i64;
            (entry.generation, self.inner.timeout_ms)
        };
        let hub = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
            let should_expire = {
                let guard = lock_pending(&hub.inner);
                match guard.as_ref() {
                    Some(entry) => {
                        entry.id == id
                            && entry.generation == generation
                            && entry.state == PendingState::Waiting
                    }
                    None => false,
                }
            };
            if should_expire {
                hub.finish(
                    &id,
                    Some(generation),
                    HandoffOutcome::NoConnection,
                    HandoffCloseStatus::Expired,
                )
                .await;
            }
        });
    }

    pub(super) async fn finish(
        &self,
        id: &str,
        generation: Option<u64>,
        outcome: HandoffOutcome,
        close_status: HandoffCloseStatus,
    ) {
        let entry = {
            let mut guard = lock_pending(&self.inner);
            let matches = match guard.as_ref() {
                Some(entry) => {
                    entry.id == id
                        && generation
                            .map(|generation| {
                                entry.generation == generation
                                    && entry.state == PendingState::Waiting
                            })
                            .unwrap_or(true)
                }
                None => false,
            };
            if !matches {
                return;
            }
            guard.take()
        };
        let Some(entry) = entry else {
            return;
        };
        if let Some(control) = entry.control.clone() {
            control.stop_screencast().await;
            control.detach().await;
        }
        if let Some(viewer) = &entry.viewer {
            viewer.send_json(&json!({"type": "done", "status": close_status.as_str()}));
            viewer.close(None);
        }
        let publisher = self
            .inner
            .publisher
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(publisher) = publisher {
            publisher.close(&entry.id, close_status, &entry.target_session_id);
        }
        if let Some(resolve) = entry.resolve {
            let _ = resolve.send(outcome);
        }
    }

    /// Cancels an active request, e.g. when the channel stops.
    pub async fn cancel_active(&self) {
        let id = {
            let guard = lock_pending(&self.inner);
            guard.as_ref().map(|entry| entry.id.clone())
        };
        if let Some(id) = id {
            self.finish(
                &id,
                None,
                HandoffOutcome::Cancelled,
                HandoffCloseStatus::Cancelled,
            )
            .await;
        }
    }
}
