//! Shared runtime state: cancellation, delegating scope, live runs and the inner registry.
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use super::delivery::ResultHandler;
use super::goal::GoalReviewer;
use super::lifecycle::TurnRunner;
use super::pool::WorkerPool;

pub type ProfileResolver = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
pub type ProfileNamesSource = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

/// Cut by a shutdown: the run keeps its checkpoint and resumes at the next start.
pub const PAUSED_FOR_SHUTDOWN: &str = "Subagent paused for shutdown";

#[derive(Clone)]
pub struct CancelToken {
    tx: Arc<watch::Sender<Option<String>>>,
}

impl CancelToken {
    pub fn new() -> Self {
        let (tx, _rx) = watch::channel::<Option<String>>(None);
        CancelToken { tx: Arc::new(tx) }
    }

    pub fn cancel(&self, reason: impl Into<String>) {
        self.tx.send_replace(Some(reason.into()));
    }

    pub fn is_cancelled(&self) -> bool {
        self.tx.borrow().is_some()
    }

    pub fn reason(&self) -> Option<String> {
        self.tx.borrow().clone()
    }

    pub async fn cancelled(&self) {
        let mut rx = self.tx.subscribe();
        if rx.borrow().is_some() {
            return;
        }
        while rx.changed().await.is_ok() {
            if rx.borrow().is_some() {
                return;
            }
        }
    }
}

impl Default for CancelToken {
    fn default() -> Self {
        CancelToken::new()
    }
}

impl PartialEq for CancelToken {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.tx, &other.tx)
    }
}

impl Eq for CancelToken {}

/// Who is delegating: routine ownership, chat session that receives the result and model profile.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DelegateScope {
    pub owner: String,
    pub parent_session_id: Option<String>,
    pub profile: Option<String>,
    pub routine_owned: bool,
}

impl DelegateScope {
    /// The routine or chat whose turn is calling right now.
    pub fn current() -> Option<Self> {
        let run = crate::tools::current_run_scope()?;
        Some(DelegateScope {
            routine_owned: run.routine_name.is_some(),
            owner: run.routine_name.unwrap_or_default(),
            parent_session_id: run.chat_session_id,
            profile: run.model_profile,
        })
    }

    pub fn is_routine_owned(&self) -> bool {
        self.routine_owned || !self.owner.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSubagent {
    pub id: String,
    pub name: String,
    pub session_id: String,
}

pub type ActiveChangeHandler = Arc<dyn Fn(&[ActiveSubagent]) + Send + Sync>;

pub(super) struct ActiveRun {
    pub(super) token: CancelToken,
    pub(super) name: String,
    pub(super) session_id: String,
}

pub(super) struct RuntimeInner {
    pub data_dir: PathBuf,
    pub runner: Arc<dyn TurnRunner>,
    pub reviewer: Option<Arc<dyn GoalReviewer>>,
    pub result_handler: Option<ResultHandler>,
    pub active_change: Option<ActiveChangeHandler>,
    pub scope: DelegateScope,
    pub profile_names: Option<Vec<String>>,
    pub profile_names_source: Option<ProfileNamesSource>,
    pub resolve_profile_id: Option<ProfileResolver>,
    pub profile_agent_id: Option<String>,
    pub max_sessions: usize,
    pub ttl_hours: u64,
    pub pool: WorkerPool,
    pub(super) active: Mutex<BTreeMap<String, ActiveRun>>,
    pub(super) tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl RuntimeInner {
    pub fn snapshot_active(&self) -> Vec<ActiveSubagent> {
        let active = self.active.lock().expect("active runs");
        active
            .iter()
            .map(|(id, run)| ActiveSubagent {
                id: id.clone(),
                name: run.name.clone(),
                session_id: run.session_id.clone(),
            })
            .collect()
    }

    pub fn notify_active(&self) {
        let Some(handler) = &self.active_change else {
            return;
        };
        let list = self.snapshot_active();
        handler(&list);
    }

    pub fn remove_active_if(&self, session_id: &str, token: &CancelToken) {
        let removed = {
            let mut active = self.active.lock().expect("active runs");
            let matches = active
                .get(session_id)
                .is_some_and(|run| run.token == *token);
            if matches {
                active.remove(session_id);
                true
            } else {
                false
            }
        };
        if removed {
            self.notify_active();
        }
    }
}
