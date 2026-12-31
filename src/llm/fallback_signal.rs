//! Abort signalling for retry waits: an abort returns immediately and never swallows the reason.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tokio::sync::Notify;

#[derive(Debug, Clone, Default)]
pub struct FallbackSignal {
    inner: Option<Arc<SignalInner>>,
}

#[derive(Debug, Default)]
struct SignalInner {
    aborted: AtomicBool,
    notify: Notify,
}

impl FallbackSignal {
    pub fn new() -> Self {
        FallbackSignal {
            inner: Some(Arc::new(SignalInner::default())),
        }
    }

    pub fn abort(&self) {
        if let Some(inner) = &self.inner {
            inner.aborted.store(true, Ordering::SeqCst);
            inner.notify.notify_waiters();
        }
    }

    pub fn is_aborted(&self) -> bool {
        self.inner
            .as_ref()
            .is_some_and(|inner| inner.aborted.load(Ordering::SeqCst))
    }
}

pub async fn wait_backoff(ms: u64, signal: Option<&FallbackSignal>) -> bool {
    if signal.is_some_and(FallbackSignal::is_aborted) {
        return false;
    }
    if ms == 0 {
        return true;
    }
    let Some(signal) = signal else {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        return true;
    };
    let inner = signal.inner.clone();
    tokio::select! {
        _ = tokio::time::sleep(Duration::from_millis(ms)) => true,
        _ = async move {
            if let Some(inner) = inner {
                inner.notify.notified().await;
            } else {
                std::future::pending::<()>().await;
            }
        } => false,
    }
}
