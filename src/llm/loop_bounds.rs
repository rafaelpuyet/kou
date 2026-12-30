//! Turn bounds, timeouts and the product instructions the loop injects.
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::Notify;

pub const MAX_ITERATIONS_DEFAULT: usize = 500;

pub const MAX_ITERATIONS_SUMMARY_REQUEST: &str = "You've reached the maximum number of tool-calling \
iterations allowed. Please provide a final response summarizing what you've found and accomplished so \
far, without calling any more tools.";

pub const EMPTY_TOOL_RESPONSE_NUDGE: &str = "You just executed tool calls but returned an empty \
response. Please process the tool results above and continue with the task.";

pub const CONTINUATION_NUDGE: &str = "Your turn is still open. Finish and verify your work, then close \
the turn with one `send_message` call. Deliver the complete result in up to four bubbles. If there is \
nothing to send, use one bubble with `[SILENT]`.";

const NO_CAP_WORDS: [&str; 7] = [
    "none",
    "null",
    "unlimited",
    "infinite",
    "infinity",
    "inf",
    "∞",
];

/// Default iteration cap; `KOU_MAX_ITERATIONS` overrides it.
pub fn resolve_max_iterations(overrides: impl Fn(&str) -> Option<String>) -> usize {
    let raw = overrides("KOU_MAX_ITERATIONS")
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if raw.is_empty() {
        return MAX_ITERATIONS_DEFAULT;
    }
    if NO_CAP_WORDS.contains(&raw.as_str()) || raw == "0" || raw == "-1" {
        return usize::MAX;
    }
    match raw.parse::<usize>() {
        Ok(value) if value > 0 => value,
        _ => MAX_ITERATIONS_DEFAULT,
    }
}

pub const DEFAULT_APPROVAL_TIMEOUT_MS: u64 = 300_000;
pub const DEFAULT_TOOL_TIMEOUT_MS: u64 = 180_000;
pub const DEFAULT_STEP_TIMEOUT_MS: u64 = 1_800_000;
/// Silence between content chunks: any received token resets it.
pub const DEFAULT_CHUNK_TIMEOUT_MS: u64 = 60_000;
/// First content token deadline: a loaded provider is slow to start.
pub const DEFAULT_FIRST_CHUNK_TIMEOUT_MS: u64 = 180_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoopTimeouts {
    pub tool_ms: u64,
    pub step_ms: u64,
    pub chunk_ms: u64,
    pub first_chunk_ms: u64,
}

fn env_ms(key: &str, fallback: u64, overrides: &impl Fn(&str) -> Option<String>) -> u64 {
    let Some(raw) = overrides(key) else {
        return fallback;
    };
    let parsed = raw.trim().parse::<i64>().unwrap_or(0);
    if parsed > 0 { parsed as u64 } else { fallback }
}

pub fn resolve_loop_timeouts(overrides: impl Fn(&str) -> Option<String>) -> LoopTimeouts {
    LoopTimeouts {
        tool_ms: env_ms("KOU_TOOL_TIMEOUT_MS", DEFAULT_TOOL_TIMEOUT_MS, &overrides),
        step_ms: env_ms("KOU_STEP_TIMEOUT_MS", DEFAULT_STEP_TIMEOUT_MS, &overrides),
        chunk_ms: env_ms("KOU_CHUNK_TIMEOUT_MS", DEFAULT_CHUNK_TIMEOUT_MS, &overrides),
        first_chunk_ms: env_ms(
            "KOU_FIRST_CHUNK_TIMEOUT_MS",
            DEFAULT_FIRST_CHUNK_TIMEOUT_MS,
            &overrides,
        ),
    }
}

/// `KOU_APPROVAL_TIMEOUT_MS` wins, then the caller's value, then the default.
pub fn approval_timeout_ms(
    fallback: Option<u64>,
    overrides: impl Fn(&str) -> Option<String>,
) -> u64 {
    let fallback = fallback.unwrap_or(DEFAULT_APPROVAL_TIMEOUT_MS);
    env_ms("KOU_APPROVAL_TIMEOUT_MS", fallback, &overrides)
}

struct LimitClock {
    left: Duration,
    since: Instant,
    waits: usize,
}

/// A deadline that stops while someone is being waited for, along with any deadline around it.
pub struct PausableLimit {
    clock: Mutex<LimitClock>,
    changed: Notify,
    outer: Option<Arc<PausableLimit>>,
}

tokio::task_local! {
    static LIMIT: Arc<PausableLimit>;
}

struct LimitPause(Arc<PausableLimit>);

impl Drop for LimitPause {
    fn drop(&mut self) {
        let mut clock = self.0.clock();
        clock.waits -= 1;
        clock.since = Instant::now();
        drop(clock);
        self.0.changed.notify_waiters();
    }
}

impl PausableLimit {
    pub fn new(limit: Duration) -> Arc<Self> {
        Arc::new(PausableLimit {
            clock: Mutex::new(LimitClock {
                left: limit,
                since: Instant::now(),
                waits: 0,
            }),
            changed: Notify::new(),
            outer: LIMIT.try_with(Arc::clone).ok(),
        })
    }

    fn clock(&self) -> std::sync::MutexGuard<'_, LimitClock> {
        self.clock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Time left, or nothing while someone is being waited for.
    fn left(&self) -> Option<Duration> {
        let clock = self.clock();
        (clock.waits == 0).then(|| clock.left.saturating_sub(clock.since.elapsed()))
    }

    pub fn is_expired(&self) -> bool {
        self.left().is_some_and(|left| left.is_zero())
    }

    async fn expired(&self) {
        loop {
            let changed = self.changed.notified();
            let mut changed = std::pin::pin!(changed);
            changed.as_mut().enable();
            match self.left() {
                None => changed.await,
                Some(left) if left.is_zero() => return,
                Some(left) => tokio::select! {
                    _ = tokio::time::sleep(left) => {}
                    _ = changed => {}
                },
            }
        }
    }

    fn pause(self: &Arc<Self>) -> Vec<LimitPause> {
        let mut paused = self
            .outer
            .as_ref()
            .map(PausableLimit::pause)
            .unwrap_or_default();
        let mut clock = self.clock();
        if clock.waits == 0 {
            clock.left = clock.left.saturating_sub(clock.since.elapsed());
        }
        clock.waits += 1;
        drop(clock);
        self.changed.notify_waiters();
        paused.push(LimitPause(self.clone()));
        paused
    }

    /// Runs `call` until it ends or the limit does; nothing when the limit came first.
    pub async fn bound<F: Future>(self: &Arc<Self>, call: F) -> Option<F::Output> {
        tokio::select! {
            biased;
            output = LIMIT.scope(self.clone(), call) => Some(output),
            _ = self.expired() => None,
        }
    }
}

/// Runs a wait for a person outside the per-operation limit.
pub async fn untimed<F: Future>(wait: F) -> F::Output {
    let _paused = LIMIT.try_with(PausableLimit::pause).unwrap_or_default();
    wait.await
}

/// Tools without anything to run: the declarations open the cached prefix, so a call that must
/// not act still declares them.
pub fn declared_tools(
    tools: &[super::messages::ToolDefinition],
) -> Vec<super::messages::ToolDefinition> {
    tools.to_vec()
}
