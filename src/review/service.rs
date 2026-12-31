// Public wiring of the background self-review service.
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use crate::llm::messages::ChatMessage;
use crate::memory::MemoryLimits;
use crate::session::TranscriptMessage;

use super::config::ReviewConfig;
use super::job::ReviewInner;
use super::persistence;
use super::queue::ReviewQueue;
use super::self_review::REVIEW_THRESHOLD_USER_MESSAGES;
use super::sink::ReviewSink;
use super::tracker::ReviewTracker;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReviewModelChoice {
    pub model: String,
    pub fallback: Option<String>,
    pub context_window: Option<u64>,
    pub error: Option<String>,
}

pub type ReviewModelResolver = Arc<dyn Fn(Option<&str>) -> ReviewModelChoice + Send + Sync>;
pub type LoadTranscript =
    Arc<dyn Fn(&Path, &str) -> Result<Vec<TranscriptMessage>, String> + Send + Sync>;
pub type BoxReviewFuture = Pin<Box<dyn Future<Output = Result<String, String>> + Send>>;
pub type ReviewGenerator = Arc<dyn Fn(ReviewRequest) -> BoxReviewFuture + Send + Sync>;

#[derive(Debug, Clone, Default)]
pub struct ReviewContext {
    pub session_id: Option<String>,
    pub cancelled: Option<Arc<AtomicBool>>,
}

#[derive(Clone)]
pub struct ReviewRequest {
    pub session_id: String,
    pub model: String,
    pub fallback: Option<String>,
    pub context_window: Option<u64>,
    pub system: String,
    pub messages: Vec<ChatMessage>,
    pub snapshot: Vec<TranscriptMessage>,
    pub tracker: ReviewTracker,
    pub cancelled: Option<Arc<AtomicBool>>,
}

pub struct ReviewDeps {
    pub data_dir: PathBuf,
    pub memory_dir: String,
    pub skills_dirs: Vec<PathBuf>,
    pub memory_limits: Option<MemoryLimits>,
    pub review_config: ReviewConfig,
    pub resolve_model: Option<ReviewModelResolver>,
    pub generator: ReviewGenerator,
    pub load_transcript: Option<LoadTranscript>,
    pub sink: Arc<dyn ReviewSink>,
    pub run_curator: Option<Arc<dyn Fn() + Send + Sync>>,
}

pub struct ReviewService {
    inner: Arc<ReviewInner>,
    queue: ReviewQueue,
}

impl ReviewService {
    pub fn new(deps: ReviewDeps) -> Self {
        ReviewService {
            inner: Arc::new(ReviewInner::new(deps)),
            queue: ReviewQueue::new(),
        }
    }

    pub fn queue(&self) -> &ReviewQueue {
        &self.queue
    }

    pub async fn drain(&self) {
        self.queue.drain().await;
    }

    pub fn add_output_tokens(&self, n: i64, session_id: Option<&str>) {
        if !self.inner.deps.review_config.enabled || n <= 0 {
            return;
        }
        let id = session_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| persistence::default_session_id(&self.inner.deps.data_dir));
        persistence::add_output_tokens(&self.inner.deps.data_dir, &id, n);
    }

    pub async fn after_turn(&self, turn: &[TranscriptMessage], ctx: &ReviewContext) {
        self.record(turn, ctx, false).await;
    }

    /// Force a review now (called on compaction).
    pub async fn force_review(&self, ctx: &ReviewContext) {
        self.record(&[], ctx, true).await;
    }

    pub fn resume_pending(&self) {
        if !self.inner.deps.review_config.enabled {
            return;
        }
        for (session, last_id, reason) in persistence::pending_rows(&self.inner.deps.data_dir) {
            self.enqueue_review(session, last_id, reason, Vec::new(), None);
        }
    }

    async fn record(&self, turn: &[TranscriptMessage], ctx: &ReviewContext, force: bool) {
        if !self.inner.deps.review_config.enabled {
            return;
        }
        let data_dir = &self.inner.deps.data_dir;
        let id = ctx
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| persistence::default_session_id(data_dir));
        let has_loader = self.inner.deps.load_transcript.is_some();
        let decision = persistence::record_turn(data_dir, &id, turn, force, has_loader);
        if let Some((last_id, reason)) = decision {
            self.enqueue_review(id, last_id, reason, turn.to_vec(), ctx.cancelled.clone());
        }
    }

    fn enqueue_review(
        &self,
        session_id: String,
        last_id: i64,
        reason: String,
        fallback: Vec<TranscriptMessage>,
        cancelled: Option<Arc<AtomicBool>>,
    ) {
        let key = serde_json::to_string(&(session_id.as_str(), last_id)).unwrap_or_default();
        let inner = Arc::clone(&self.inner);
        self.queue.enqueue(
            move || {
                let inner = Arc::clone(&inner);
                async move {
                    inner
                        .run_job(session_id, last_id, reason, fallback, cancelled)
                        .await;
                }
            },
            key,
        );
    }
}

/// Snapshot load used by the job when a transcript loader seam is present.
pub(super) fn loaded_snapshot(
    loader: &LoadTranscript,
    data_dir: &Path,
    session_id: &str,
) -> Result<Vec<TranscriptMessage>, String> {
    let rows = loader(data_dir, session_id)?;
    Ok(super::self_review::last_user_messages(
        &rows,
        REVIEW_THRESHOLD_USER_MESSAGES as usize,
    ))
}

impl std::fmt::Debug for ReviewService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReviewService")
            .field("enabled", &self.inner.deps.review_config.enabled)
            .finish()
    }
}
