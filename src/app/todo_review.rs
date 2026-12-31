//! Isolated task review: runs the routine model with a send_message decision and reports once.
use std::path::{Path, PathBuf};
use std::sync::Arc;

use futures_util::future::BoxFuture;

use crate::memory::{ActivityReportOptions, append_activity_report};
use crate::routine::{ChannelDelivery, RoutineNotification};
use crate::session::SessionStore;
use crate::storage::open_db;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TodoReviewResult {
    pub delivered: bool,
    pub queued: bool,
    pub silent: bool,
}

impl TodoReviewResult {
    pub fn skipped() -> Self {
        TodoReviewResult {
            delivered: false,
            queued: false,
            silent: true,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TodoReviewNotification {
    pub status: Option<ChannelDelivery>,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TodoReviewOutcome {
    pub text: String,
    pub used: bool,
    pub silent: bool,
}

/// Receives the chat and the assignment.
pub type TodoReviewRunner = Arc<
    dyn Fn(String, String) -> BoxFuture<'static, Result<TodoReviewOutcome, String>> + Send + Sync,
>;
pub type TodoReviewNotify = Arc<
    dyn Fn(String, String) -> BoxFuture<'static, Result<TodoReviewNotification, String>>
        + Send
        + Sync,
>;

#[derive(Clone)]
pub struct TodoReviewDeps {
    pub data_dir: PathBuf,
    pub run: TodoReviewRunner,
    pub notify: TodoReviewNotify,
}

pub struct TodoReviewer {
    deps: TodoReviewDeps,
}

fn session_exists(data_dir: &Path, id: &str) -> bool {
    open_db(data_dir)
        .ok()
        .map(|db| SessionStore::open(db).session_exists(id).unwrap_or(false))
        .unwrap_or(false)
}

fn log_journal(data_dir: &Path, session_id: &str, body: &str) {
    let _ = append_activity_report(
        data_dir,
        &crate::config::clock::local_dmy_now(),
        body,
        None,
        None,
        Some(ActivityReportOptions {
            at: None,
            session_id: Some(session_id.to_owned()),
            routine: None,
            source: Some("todo-review".to_owned()),
        }),
    );
}

impl TodoReviewer {
    pub fn new(deps: TodoReviewDeps) -> Self {
        TodoReviewer { deps }
    }

    pub async fn run(&self, text: &str, session_id: &str) -> Result<TodoReviewResult, String> {
        let destination = session_id.trim().to_owned();
        if destination.is_empty() || !session_exists(&self.deps.data_dir, &destination) {
            return Ok(TodoReviewResult::skipped());
        }
        let outcome = (self.deps.run)(destination.clone(), text.to_owned()).await?;
        let staged = outcome.text.trim().to_owned();
        if outcome.silent || !outcome.used || staged.is_empty() {
            log_journal(
                &self.deps.data_dir,
                &destination,
                "[todo-review] Task review finished with no changes or notices.",
            );
            return Ok(TodoReviewResult::skipped());
        }
        // A chat deleted during the run must not receive a notice.
        if !session_exists(&self.deps.data_dir, &destination) {
            return Ok(TodoReviewResult::skipped());
        }
        let notification: TodoReviewNotification =
            (self.deps.notify)(staged.clone(), destination.clone()).await?;
        let status = notification.status.unwrap_or(ChannelDelivery::Delivered);
        if status == ChannelDelivery::Failed {
            let detail = notification
                .error
                .map(|error| format!(": {error}"))
                .unwrap_or_default();
            return Err(format!("todo review delivery failed{detail}"));
        }
        let clipped: String = staged.chars().take(4000).collect();
        log_journal(
            &self.deps.data_dir,
            &destination,
            &format!("[todo-review] {clipped}"),
        );
        Ok(TodoReviewResult {
            delivered: status == ChannelDelivery::Delivered,
            queued: status == ChannelDelivery::Queued,
            silent: false,
        })
    }
}

/// Converts the routine notification callback's optional error into the review outcome.
pub fn review_notification(result: Option<RoutineNotification>) -> TodoReviewNotification {
    match result {
        Some(result) => TodoReviewNotification {
            status: Some(result.status),
            error: result.error,
        },
        None => TodoReviewNotification {
            status: Some(ChannelDelivery::Delivered),
            error: None,
        },
    }
}
