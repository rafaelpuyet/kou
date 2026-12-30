//! Turn liveness guard: counts inactivity, pauses while a person decides, and names deadlines.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

pub const DEFAULT_TURN_INACTIVITY_MS: i64 = 600_000;
pub const TURN_LIVENESS_POLL_MS: i64 = 15_000;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("turn had no activity for {ms} ms")]
pub struct TurnInactivityError {
    pub ms: i64,
}

pub fn format_inactivity_ms(ms: i64) -> String {
    if ms < 1_000 {
        return "less than a second".to_owned();
    }
    let seconds = ((ms as f64) / 1_000.0).round() as i64;
    if seconds < 60 {
        return format!("{seconds} second{}", if seconds == 1 { "" } else { "s" });
    }
    let minutes = ((seconds as f64) / 60.0).round() as i64;
    if minutes < 60 {
        return format!("{minutes} minute{}", if minutes == 1 { "" } else { "s" });
    }
    let hours = ((minutes as f64) / 60.0).round() as i64;
    format!("{hours} hour{}", if hours == 1 { "" } else { "s" })
}

/// `KOU_TURN_INACTIVITY_MS` wins over the default; zero or negative disables the guard.
pub fn resolve_turn_inactivity_ms() -> i64 {
    match std::env::var("KOU_TURN_INACTIVITY_MS") {
        Ok(raw) if !raw.trim().is_empty() => raw
            .trim()
            .parse::<i64>()
            .unwrap_or(DEFAULT_TURN_INACTIVITY_MS),
        _ => DEFAULT_TURN_INACTIVITY_MS,
    }
}

/// Production cadence, or a quarter of a shorter budget so it is still enforced promptly.
pub fn liveness_poll_ms(inactivity_ms: i64) -> i64 {
    TURN_LIVENESS_POLL_MS.min(inactivity_ms / 4).max(1)
}

pub struct TurnLiveness {
    inactivity_ms: i64,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    last_activity: std::sync::Mutex<i64>,
    paused: AtomicBool,
    stopped: AtomicBool,
    tripped: AtomicBool,
}

impl TurnLiveness {
    pub fn new(inactivity_ms: i64) -> Self {
        Self::with_clock(
            inactivity_ms,
            Arc::new(|| chrono::Utc::now().timestamp_millis()),
        )
    }

    pub fn with_clock(inactivity_ms: i64, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        let start = now();
        TurnLiveness {
            inactivity_ms,
            now,
            last_activity: std::sync::Mutex::new(start),
            paused: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            tripped: AtomicBool::new(false),
        }
    }

    pub fn touch(&self) {
        *self.last_activity.lock().expect("liveness") = (self.now)();
    }

    pub fn pause(&self) {
        self.paused.store(true, Ordering::SeqCst);
    }

    pub fn resume(&self) {
        self.paused.store(false, Ordering::SeqCst);
        self.touch();
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
    }

    pub fn tripped(&self) -> bool {
        self.tripped.load(Ordering::SeqCst)
    }

    /// Returns the timeout error once when the deadline passed without activity.
    pub fn poll(&self) -> Option<TurnInactivityError> {
        if self.inactivity_ms <= 0
            || self.stopped.load(Ordering::SeqCst)
            || self.tripped.load(Ordering::SeqCst)
            || self.paused.load(Ordering::SeqCst)
        {
            return None;
        }
        let now = (self.now)();
        let last = *self.last_activity.lock().expect("liveness");
        if now - last < self.inactivity_ms {
            return None;
        }
        let last = *self.last_activity.lock().expect("liveness");
        if (self.now)() - last < self.inactivity_ms {
            return None;
        }
        self.tripped.store(true, Ordering::SeqCst);
        self.stop();
        Some(TurnInactivityError {
            ms: self.inactivity_ms,
        })
    }
}
