//! Cooperative cancellation shared by gateway turns, tools and model streams.
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

use tokio::sync::Notify;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnCancelKind {
    Interrupted,
    Superseded,
    Shutdown,
    Deleted,
    External,
    Inactivity,
}

impl TurnCancelKind {
    fn code(self) -> u8 {
        match self {
            TurnCancelKind::Interrupted => 0,
            TurnCancelKind::Superseded => 1,
            TurnCancelKind::Shutdown => 2,
            TurnCancelKind::Deleted => 3,
            TurnCancelKind::External => 4,
            TurnCancelKind::Inactivity => 5,
        }
    }

    fn from_code(code: u8) -> Self {
        match code {
            1 => TurnCancelKind::Superseded,
            2 => TurnCancelKind::Shutdown,
            3 => TurnCancelKind::Deleted,
            4 => TurnCancelKind::External,
            5 => TurnCancelKind::Inactivity,
            _ => TurnCancelKind::Interrupted,
        }
    }
}

struct Inner {
    cancelled: AtomicBool,
    kind: AtomicU8,
    reason: Mutex<String>,
    inactivity_ms: Mutex<Option<i64>>,
    notify: Notify,
}

/// A one-way cancellation signal with the reason that cut the work.
#[derive(Clone)]
pub struct TurnCancellation {
    inner: std::sync::Arc<Inner>,
}

impl Default for TurnCancellation {
    fn default() -> Self {
        Self::new()
    }
}

impl TurnCancellation {
    pub fn new() -> Self {
        TurnCancellation {
            inner: std::sync::Arc::new(Inner {
                cancelled: AtomicBool::new(false),
                kind: AtomicU8::new(TurnCancelKind::Interrupted.code()),
                reason: Mutex::new("turn interrupted".to_owned()),
                inactivity_ms: Mutex::new(None),
                notify: Notify::new(),
            }),
        }
    }

    pub fn cancel(&self) {
        self.cancel_with_reason("turn interrupted");
    }

    pub fn cancel_with_reason(&self, reason: impl Into<String>) {
        self.set_cancelled(TurnCancelKind::Interrupted, reason, None);
    }

    pub fn cancel_with_kind(&self, kind: TurnCancelKind, reason: impl Into<String>) {
        self.set_cancelled(kind, reason, None);
    }

    pub fn cancel_inactivity(&self, ms: i64) {
        self.set_cancelled(
            TurnCancelKind::Inactivity,
            format!("turn had no activity for {ms} ms"),
            Some(ms),
        );
    }

    /// Cancels for the same reason as `other`.
    pub fn follow(&self, other: &TurnCancellation) {
        if let Some(kind) = other.kind() {
            self.set_cancelled(kind, other.reason(), other.inactivity_ms());
        }
    }

    fn set_cancelled(
        &self,
        kind: TurnCancelKind,
        reason: impl Into<String>,
        inactivity_ms: Option<i64>,
    ) {
        if !self.inner.cancelled.swap(true, Ordering::SeqCst) {
            self.inner.kind.store(kind.code(), Ordering::SeqCst);
            if let Ok(mut stored) = self.inner.reason.lock() {
                *stored = reason.into();
            }
            if let Ok(mut stored) = self.inner.inactivity_ms.lock() {
                *stored = inactivity_ms;
            }
        }
        self.inner.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.inner.cancelled.load(Ordering::SeqCst)
    }

    pub fn kind(&self) -> Option<TurnCancelKind> {
        self.is_cancelled()
            .then(|| TurnCancelKind::from_code(self.inner.kind.load(Ordering::SeqCst)))
    }

    pub fn is_superseded(&self) -> bool {
        self.kind() == Some(TurnCancelKind::Superseded)
    }

    pub fn is_shutdown(&self) -> bool {
        self.kind() == Some(TurnCancelKind::Shutdown)
    }

    pub fn inactivity_ms(&self) -> Option<i64> {
        self.inner
            .inactivity_ms
            .lock()
            .ok()
            .and_then(|value| *value)
    }

    pub fn reason(&self) -> String {
        self.inner
            .reason
            .lock()
            .map(|reason| reason.clone())
            .unwrap_or_else(|_| "turn interrupted".to_owned())
    }

    pub async fn cancelled(&self) {
        loop {
            let notified = self.inner.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_cancelled() {
                return;
            }
            notified.await;
            if self.is_cancelled() {
                return;
            }
        }
    }
}
