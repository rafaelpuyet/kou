//! Outcome shape handed to the parent and the concurrency pool that bounds worker rounds.
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::runtime::CancelToken;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentOutcome {
    pub id: String,
    pub goal: String,
    pub ok: bool,
    pub result: String,
}

/// The one place a subagent result becomes the text the parent reads.
pub fn format_subagent_result(outcome: &SubagentOutcome, tag: Option<&str>) -> String {
    let head = if outcome.ok {
        "[subagent finished]"
    } else {
        "[subagent failed]"
    };
    let reference = match tag {
        Some(tag) if !tag.is_empty() => format!(" [subagent-result:{tag}]"),
        _ => String::new(),
    };
    let result = if outcome.result.trim().is_empty() {
        "The subagent finished without a result."
    } else {
        outcome.result.as_str()
    };
    format!("{head}{reference} goal: {}\n\n{result}", outcome.goal)
}

#[derive(Clone)]
pub struct WorkerPool {
    semaphore: Arc<Semaphore>,
}

impl WorkerPool {
    pub fn new(max_concurrency: usize) -> Self {
        WorkerPool {
            semaphore: Arc::new(Semaphore::new(max_concurrency.max(1))),
        }
    }

    pub async fn acquire(&self, cancel: &CancelToken) -> Option<OwnedSemaphorePermit> {
        if cancel.is_cancelled() {
            return None;
        }
        tokio::select! {
            permit = self.semaphore.clone().acquire_owned() => permit.ok(),
            _ = cancel.cancelled() => None,
        }
    }
}
