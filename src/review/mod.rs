//! Background self-review: cadence, reviewer prompt, evidence transcript, queue and persistence.
mod config;
mod job;
mod persistence;
pub mod queue;
pub mod self_review;
mod service;
mod sink;
mod tracker;
pub mod transcript;

pub use config::{
    REVIEW_JOURNAL_LIMIT, REVIEW_REPORT_LIMIT, REVIEW_SUMMARY_LIMIT, ReviewConfig,
    read_review_config, review_config_from_extras,
};
pub use queue::ReviewQueue;
pub use self_review::{
    REVIEW_THRESHOLD_OUTPUT_TOKENS, REVIEW_THRESHOLD_TOOL_CALLS, REVIEW_THRESHOLD_USER_MESSAGES,
    ReviewCadence, ReviewJournal, ReviewThresholds, build_reviewer_system, completed_writes,
    confirmed_write, count_user_messages, extract_review_journal, last_user_messages,
    review_messages, to_messages,
};
pub use service::{
    BoxReviewFuture, LoadTranscript, ReviewContext, ReviewDeps, ReviewGenerator, ReviewModelChoice,
    ReviewModelResolver, ReviewRequest, ReviewService,
};
pub use sink::{DefaultReviewSink, ReviewSink};
pub use tracker::ReviewTracker;
pub use transcript::{ReviewTranscript, redact};
