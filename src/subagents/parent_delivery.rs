//! Delivery of a finished subagent outcome to its parent chat: tagged message dedupe,
//! durable pending wake-up and retry loop with injectable store and notice scheduler.
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use super::delivery::{
    NoticeScheduler, PendingSubagentResult, list_pending_subagent_results,
    record_pending_subagent_result, remove_pending_subagent_result, subagent_notice_message,
    subagent_result_message, subagent_result_tag,
};
use super::pool::SubagentOutcome;
use super::sessions::{now_iso, open_store};
use super::state::CancelToken;
use crate::session::SessionStore;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParentDeliveryOutcome {
    pub stamp: String,
    pub tag: String,
    pub attempts: u32,
    pub deduplicated: bool,
    pub parent_missing: bool,
    pub pending: bool,
}

/// Delivers outcomes to the parent chat with either direct transcript writes or a
/// scheduled wake-up notice that survives failures in the pending table.
pub struct ParentDelivery {
    data_dir: PathBuf,
    schedule: Option<NoticeScheduler>,
    store: Option<Arc<SessionStore>>,
    retry_delay_ms: u64,
    max_attempts: Option<usize>,
    cancel: Option<CancelToken>,
    child_notice: bool,
}

impl ParentDelivery {
    pub fn new(data_dir: impl Into<PathBuf>, schedule: NoticeScheduler) -> Self {
        ParentDelivery {
            data_dir: data_dir.into(),
            schedule: Some(schedule),
            store: None,
            retry_delay_ms: 60_000,
            max_attempts: None,
            cancel: None,
            child_notice: true,
        }
    }

    pub fn transcript_only(data_dir: impl Into<PathBuf>) -> Self {
        ParentDelivery {
            data_dir: data_dir.into(),
            schedule: None,
            store: None,
            retry_delay_ms: 60_000,
            max_attempts: None,
            cancel: None,
            child_notice: true,
        }
    }

    pub fn with_store(mut self, store: Arc<SessionStore>) -> Self {
        self.store = Some(store);
        self
    }

    pub fn with_retry_delay_ms(mut self, delay_ms: u64) -> Self {
        self.retry_delay_ms = delay_ms;
        self
    }

    pub fn with_max_attempts(mut self, attempts: usize) -> Self {
        self.max_attempts = Some(attempts.max(1));
        self
    }

    pub fn with_cancel(mut self, cancel: CancelToken) -> Self {
        self.cancel = Some(cancel);
        self
    }

    /// Leaves unread notices pending for the next start.
    pub fn stop(&self) {
        if let Some(cancel) = &self.cancel {
            cancel.cancel("shutdown");
        }
    }

    pub fn without_child_notice(mut self) -> Self {
        self.child_notice = false;
        self
    }

    fn store(&self) -> Result<Arc<SessionStore>, String> {
        if let Some(store) = &self.store {
            return Ok(store.clone());
        }
        Ok(Arc::new(
            open_store(&self.data_dir).map_err(|error| error.to_string())?,
        ))
    }

    fn transcript_has_tag(store: &SessionStore, agent_id: &str, tag: &str) -> Result<bool, String> {
        let messages = store
            .load_transcript(agent_id)
            .map_err(|error| error.to_string())?;
        Ok(messages.iter().any(|message| message.content.contains(tag)))
    }

    async fn wait_retry(&self) -> bool {
        let delay = Duration::from_millis(self.retry_delay_ms);
        match &self.cancel {
            Some(cancel) => {
                tokio::select! {
                    _ = cancel.cancelled() => false,
                    _ = tokio::time::sleep(delay) => !cancel.is_cancelled(),
                }
            }
            None => {
                tokio::time::sleep(delay).await;
                true
            }
        }
    }

    async fn schedule_with_retry(
        &self,
        session_id: &str,
        notice: &PendingSubagentResult,
        schedule: &NoticeScheduler,
    ) -> Result<(u32, bool), String> {
        let mut attempts = 0u32;
        loop {
            if self.cancel.as_ref().is_some_and(CancelToken::is_cancelled) {
                return Ok((attempts, true));
            }
            attempts = attempts.saturating_add(1);
            let message = subagent_notice_message(session_id, notice);
            let scheduled = match &self.cancel {
                Some(cancel) => tokio::select! {
                    result = schedule(message) => result,
                    _ = cancel.cancelled() => return Ok((attempts, true)),
                },
                None => schedule(message).await,
            };
            match scheduled {
                Ok(()) => {
                    remove_pending_subagent_result(&self.data_dir, session_id, notice)
                        .map_err(|error| error.to_string())?;
                    return Ok((attempts, false));
                }
                Err(error) => {
                    if self
                        .max_attempts
                        .is_some_and(|limit| attempts as usize >= limit)
                    {
                        return Err(format!(
                            "[subagent] notice {} left pending: {error}",
                            notice.id
                        ));
                    }
                    if !self.wait_retry().await {
                        return Ok((attempts, true));
                    }
                }
            }
        }
    }

    pub async fn deliver(
        &self,
        outcome: &SubagentOutcome,
        at: Option<&str>,
        parent_session_id: &str,
    ) -> Result<ParentDeliveryOutcome, String> {
        let stamp = at.map(str::to_owned).unwrap_or_else(now_iso);
        let tag = format!(
            "[subagent-result:{}]",
            subagent_result_tag(&outcome.id, &stamp)
        );
        let message = subagent_result_message(outcome, &stamp);
        let store = self.store()?;
        if self.child_notice {
            let child_agent = format!("session-{}", outcome.id);
            if !Self::transcript_has_tag(&store, &child_agent, &tag)? {
                store
                    .append_messages(&child_agent, std::slice::from_ref(&message))
                    .map_err(|error| error.to_string())?;
            }
        }
        let parent = parent_session_id.trim();
        if parent.is_empty() {
            return Ok(ParentDeliveryOutcome {
                stamp,
                tag,
                attempts: 0,
                deduplicated: false,
                parent_missing: true,
                pending: false,
            });
        }
        if store
            .session(parent)
            .map_err(|error| error.to_string())?
            .is_none()
        {
            return Ok(ParentDeliveryOutcome {
                stamp,
                tag,
                attempts: 0,
                deduplicated: false,
                parent_missing: true,
                pending: false,
            });
        }
        if Self::transcript_has_tag(&store, parent, &tag)? {
            return Ok(ParentDeliveryOutcome {
                stamp,
                tag,
                attempts: 0,
                deduplicated: true,
                parent_missing: false,
                pending: false,
            });
        }
        let Some(schedule) = self.schedule.clone() else {
            store
                .append_messages(parent, std::slice::from_ref(&message))
                .map_err(|error| error.to_string())?;
            return Ok(ParentDeliveryOutcome {
                stamp,
                tag,
                attempts: 0,
                deduplicated: false,
                parent_missing: false,
                pending: false,
            });
        };
        let notice = PendingSubagentResult {
            id: outcome.id.clone(),
            at: stamp.clone(),
            ok: outcome.ok,
        };
        record_pending_subagent_result(&self.data_dir, parent, &notice, &message)
            .map_err(|error| error.to_string())?;
        let (attempts, pending) = self.schedule_with_retry(parent, &notice, &schedule).await?;
        Ok(ParentDeliveryOutcome {
            stamp,
            tag,
            attempts,
            deduplicated: false,
            parent_missing: false,
            pending,
        })
    }

    /// Retries pending notices for the given chats; returns how many were admitted.
    pub async fn resume_pending(&self, sessions: &[String]) -> Result<usize, String> {
        let Some(schedule) = self.schedule.clone() else {
            return Ok(0);
        };
        let mut waiting = Vec::new();
        for session_id in sessions {
            let notices = list_pending_subagent_results(&self.data_dir, session_id)
                .map_err(|error| error.to_string())?;
            waiting.extend(notices.into_iter().map(|notice| (session_id, notice)));
        }
        let results =
            futures_util::future::join_all(waiting.iter().map(|(session_id, notice)| {
                self.schedule_with_retry(session_id, notice, &schedule)
            }))
            .await;
        let mut delivered = 0;
        for result in results {
            if !result?.1 {
                delivered += 1;
            }
        }
        Ok(delivered)
    }
}

/// Writes the tagged result once to the child transcript and to the parent chat.
pub async fn deliver_to_parent(
    data_dir: &Path,
    outcome: &SubagentOutcome,
    at: Option<&str>,
    parent_session_id: &str,
) -> Result<ParentDeliveryOutcome, String> {
    ParentDelivery::transcript_only(data_dir)
        .deliver(outcome, at, parent_session_id)
        .await
}
