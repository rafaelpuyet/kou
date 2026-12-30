//! Stream watchdogs: cut a model call that never starts, goes silent or outlives its step.
use std::collections::HashSet;
use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;

use futures_util::Stream;
use futures_util::StreamExt;
use tokio::time::Instant;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelCallCap {
    FirstChunk,
    Chunk,
    Step,
}

impl ModelCallCap {
    pub fn as_str(self) -> &'static str {
        match self {
            ModelCallCap::FirstChunk => "first-chunk",
            ModelCallCap::Chunk => "chunk",
            ModelCallCap::Step => "step",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelCallTimeoutError {
    pub cap: ModelCallCap,
    pub ms: u64,
}

impl ModelCallTimeoutError {
    pub fn new(cap: ModelCallCap, ms: u64) -> Self {
        ModelCallTimeoutError { cap, ms }
    }
}

impl std::fmt::Display for ModelCallTimeoutError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.cap {
            ModelCallCap::FirstChunk => write!(
                formatter,
                "model call timeout: no content within {} ms (first-chunk limit)",
                self.ms
            ),
            ModelCallCap::Chunk => write!(
                formatter,
                "model call timeout: no content for {} ms (chunk limit)",
                self.ms
            ),
            ModelCallCap::Step => write!(
                formatter,
                "model call timeout: {} ms step limit reached",
                self.ms
            ),
        }
    }
}

impl std::error::Error for ModelCallTimeoutError {}

impl super::fallback::FallbackError for ModelCallTimeoutError {
    fn is_call_timeout(&self) -> bool {
        true
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchPart {
    StartStep,
    FinishStep,
    Text(String),
    Reasoning(String),
    ToolCall { id: String, name: String },
    ToolResult { id: String },
    Other,
}

impl WatchPart {
    fn visible(&self) -> bool {
        match self {
            WatchPart::Text(text) => !text.is_empty(),
            WatchPart::Reasoning(text) => !text.is_empty(),
            _ => false,
        }
    }
}

#[derive(Clone)]
pub struct WatchLimits {
    pub first_chunk_ms: u64,
    pub chunk_ms: u64,
    pub step_ms: u64,
    pub busy: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
}

impl WatchLimits {
    pub fn new(first_chunk_ms: u64, chunk_ms: u64, step_ms: u64) -> Self {
        WatchLimits {
            first_chunk_ms,
            chunk_ms,
            step_ms,
            busy: None,
        }
    }

    pub fn with_busy(mut self, busy: Arc<dyn Fn() -> bool + Send + Sync>) -> Self {
        self.busy = Some(busy);
        self
    }

    fn busy(&self) -> bool {
        self.busy.as_ref().is_some_and(|busy| busy())
    }
}

struct Deadlines {
    silence: Option<(ModelCallCap, Instant)>,
    step: Option<Instant>,
    step_paused: Option<Duration>,
    pending_tools: HashSet<String>,
}

impl Deadlines {
    fn arm_silence(&mut self, cap: ModelCallCap, ms: u64) {
        self.silence = Some((cap, Instant::now() + Duration::from_millis(ms)));
    }

    fn clear_silence(&mut self) {
        self.silence = None;
    }

    fn arm_step(&mut self, ms: u64) {
        self.step = Some(Instant::now() + Duration::from_millis(ms));
        self.step_paused = None;
    }

    fn clear_step(&mut self) {
        self.step = None;
    }

    fn pause_step(&mut self) {
        if let Some(deadline) = self.step.take() {
            self.step_paused = Some(deadline.saturating_duration_since(Instant::now()));
        }
    }

    fn resume_step(&mut self) {
        if let Some(remaining) = self.step_paused.take() {
            self.step = Some(Instant::now() + remaining);
        }
    }
}

fn apply_part(
    deadlines: &mut Deadlines,
    limits: &WatchLimits,
    part: &WatchPart,
) -> Option<ModelCallTimeoutError> {
    match part {
        WatchPart::StartStep => {
            deadlines.pending_tools.clear();
            deadlines.step_paused = None;
            deadlines.arm_silence(ModelCallCap::FirstChunk, limits.first_chunk_ms);
            deadlines.arm_step(limits.step_ms);
        }
        WatchPart::FinishStep => {
            deadlines.clear_step();
            deadlines.step_paused = None;
            if deadlines.pending_tools.is_empty() {
                deadlines.arm_silence(ModelCallCap::FirstChunk, limits.first_chunk_ms);
            }
        }
        WatchPart::ToolCall { id, name } => {
            deadlines.pending_tools.insert(id.clone());
            if name == "call" || name == "clarify" {
                deadlines.pause_step();
            }
            deadlines.clear_silence();
        }
        WatchPart::ToolResult { id } => {
            if deadlines.pending_tools.remove(id) {
                deadlines.resume_step();
                if deadlines.pending_tools.is_empty() {
                    deadlines.arm_silence(ModelCallCap::Chunk, limits.chunk_ms);
                }
            }
        }
        part if part.visible() && deadlines.pending_tools.is_empty() => {
            deadlines.arm_silence(ModelCallCap::Chunk, limits.chunk_ms);
        }
        _ => {}
    }
    None
}

/// Drives a streamed turn with the three watchdogs, handing each part to `on_part`.
pub async fn watch_model_stream<S>(
    parts: S,
    limits: WatchLimits,
    mut on_part: impl FnMut(&WatchPart),
) -> Result<(), ModelCallTimeoutError>
where
    S: Stream<Item = WatchPart>,
{
    let mut parts = pin!(parts);
    let mut deadlines = Deadlines {
        silence: None,
        step: None,
        step_paused: None,
        pending_tools: HashSet::new(),
    };
    deadlines.arm_silence(ModelCallCap::FirstChunk, limits.first_chunk_ms);
    deadlines.arm_step(limits.step_ms);
    loop {
        let next_deadline = match (deadlines.silence.map(|(_, at)| at), deadlines.step) {
            (Some(left), Some(right)) => Some(left.min(right)),
            (Some(at), None) | (None, Some(at)) => Some(at),
            (None, None) => None,
        };
        let next = if let Some(deadline) = next_deadline {
            tokio::select! {
                biased;
                part = parts.next() => Some(part),
                _ = tokio::time::sleep_until(deadline) => None,
            }
        } else {
            Some(parts.next().await)
        };
        match next {
            Some(Some(part)) => {
                apply_part(&mut deadlines, &limits, &part);
                on_part(&part);
            }
            Some(None) => return Ok(()),
            None => {
                let now = Instant::now();
                let silence_due = deadlines
                    .silence
                    .is_some_and(|(_, deadline)| deadline <= now);
                let step_due = deadlines.step.is_some_and(|deadline| deadline <= now);
                if silence_due && !step_due {
                    let (cap, _) = deadlines.silence.take().expect("silence deadline");
                    if limits.busy() {
                        let ms = match cap {
                            ModelCallCap::FirstChunk => limits.first_chunk_ms,
                            _ => limits.chunk_ms,
                        };
                        deadlines.arm_silence(cap, ms);
                        continue;
                    }
                    let ms = match cap {
                        ModelCallCap::FirstChunk => limits.first_chunk_ms,
                        _ => limits.chunk_ms,
                    };
                    return Err(ModelCallTimeoutError::new(cap, ms));
                }
                if step_due {
                    return Err(ModelCallTimeoutError::new(
                        ModelCallCap::Step,
                        limits.step_ms,
                    ));
                }
            }
        }
    }
}
