//! Subagent runtime: live run registry, cancellation, startup recovery and the public
//! entry point the tool calls. The model runtime is injected as traits, never called here.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tokio::task::JoinHandle;

use super::delivery::ResultHandler;
use super::goal::GoalReviewer;
use super::lifecycle::{self, TurnRunner};
use super::pool::WorkerPool;
use super::runs::{SubagentRun, clear_subagent_run, list_subagent_runs};
use super::sessions::{clear_turn_checkpoint, get_session, open_store, sweep_expired_sessions};
pub use super::state::{ActiveChangeHandler, ActiveSubagent, CancelToken, DelegateScope};
use super::state::{ProfileNamesSource, ProfileResolver, RuntimeInner};
use super::tools::DelegateTaskResult;
use crate::storage::StorageError;

#[derive(Clone)]
pub struct DelegateRuntime {
    pub(super) inner: Arc<RuntimeInner>,
}

impl DelegateRuntime {
    pub fn new(data_dir: impl Into<PathBuf>, runner: Arc<dyn TurnRunner>) -> Self {
        let max_sessions = super::tools::DELEGATE_TASK_MAX_SESSIONS;
        DelegateRuntime {
            inner: Arc::new(RuntimeInner {
                data_dir: data_dir.into(),
                runner,
                reviewer: None,
                result_handler: None,
                active_change: None,
                scope: DelegateScope::default(),
                profile_names: None,
                profile_names_source: None,
                resolve_profile_id: None,
                profile_agent_id: None,
                max_sessions,
                ttl_hours: crate::config::Config::default().subagents.ttl_hours,
                pool: WorkerPool::new(max_sessions),
                active: Mutex::new(BTreeMap::new()),
                tasks: Mutex::new(Vec::new()),
            }),
        }
    }

    fn inner_mut(&mut self) -> &mut RuntimeInner {
        Arc::get_mut(&mut self.inner).expect("runtime builder requires a unique instance")
    }

    pub fn with_reviewer(mut self, reviewer: Arc<dyn GoalReviewer>) -> Self {
        self.inner_mut().reviewer = Some(reviewer);
        self
    }

    pub fn with_result_handler(mut self, handler: ResultHandler) -> Self {
        self.inner_mut().result_handler = Some(handler);
        self
    }

    pub fn with_on_active_change(mut self, handler: ActiveChangeHandler) -> Self {
        self.inner_mut().active_change = Some(handler);
        self
    }

    pub fn with_scope(mut self, scope: DelegateScope) -> Self {
        self.inner_mut().scope = scope;
        self
    }

    pub fn with_profile_names(mut self, names: Vec<String>) -> Self {
        self.inner_mut().profile_names = Some(names);
        self
    }

    pub fn with_profile_names_source(mut self, source: ProfileNamesSource) -> Self {
        self.inner_mut().profile_names_source = Some(source);
        self
    }

    pub fn with_profile_resolver(mut self, resolver: ProfileResolver) -> Self {
        self.inner_mut().resolve_profile_id = Some(resolver);
        self
    }

    pub fn with_profile_agent_id(mut self, id: impl Into<String>) -> Self {
        self.inner_mut().profile_agent_id = Some(id.into());
        self
    }

    pub fn with_max_sessions(mut self, max: usize) -> Self {
        self.inner_mut().max_sessions = max.max(1);
        self
    }

    pub fn with_max_concurrency(mut self, max: usize) -> Self {
        self.inner_mut().pool = WorkerPool::new(max);
        self
    }

    pub fn with_ttl_hours(mut self, hours: u64) -> Self {
        self.inner_mut().ttl_hours = hours;
        self
    }

    pub fn data_dir(&self) -> &Path {
        &self.inner.data_dir
    }

    pub fn ttl_hours(&self) -> u64 {
        self.inner.ttl_hours
    }

    pub fn profile_names(&self) -> Option<&[String]> {
        self.inner.profile_names.as_deref()
    }

    pub fn current_profile_names(&self) -> Option<Vec<String>> {
        match &self.inner.profile_names_source {
            Some(source) => Some(source()),
            None => self.inner.profile_names.clone(),
        }
    }

    pub fn runner(&self) -> &Arc<dyn TurnRunner> {
        &self.inner.runner
    }

    pub fn reviewer(&self) -> Option<Arc<dyn GoalReviewer>> {
        self.inner.reviewer.clone()
    }

    pub fn result_handler(&self) -> Option<ResultHandler> {
        self.inner.result_handler.clone()
    }

    pub async fn acquire_permit(
        &self,
        cancel: &CancelToken,
    ) -> Option<tokio::sync::OwnedSemaphorePermit> {
        self.inner.pool.acquire(cancel).await
    }

    pub fn active_subagents(&self) -> Vec<ActiveSubagent> {
        self.inner.snapshot_active()
    }

    pub fn is_active(&self, session_id: &str) -> bool {
        self.inner
            .active
            .lock()
            .expect("active runs")
            .contains_key(session_id)
    }

    pub(super) fn remove_active(&self, session_id: &str, token: &CancelToken) {
        self.inner.remove_active_if(session_id, token);
    }

    pub(super) fn notify_active(&self) {
        self.inner.notify_active();
    }

    pub(super) fn cancel_active(&self, session_id: &str, reason: &str) {
        let token = {
            let active = self.inner.active.lock().expect("active runs");
            active.get(session_id).map(|run| run.token.clone())
        };
        if let Some(token) = token {
            token.cancel(reason);
            self.inner.remove_active_if(session_id, &token);
        }
    }

    pub(super) fn spawn_worker<F>(
        &self,
        session_id: String,
        name: String,
        parent_session_id: String,
        token: CancelToken,
        future: F,
    ) where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        {
            let mut active = self.inner.active.lock().expect("active runs");
            active.insert(
                session_id.clone(),
                super::state::ActiveRun {
                    token: token.clone(),
                    name,
                    session_id: parent_session_id,
                },
            );
        }
        self.notify_active();
        {
            let mut tasks = self.inner.tasks.lock().expect("tasks");
            tasks.retain(|handle| !handle.is_finished());
        }
        let inner = self.inner.clone();
        let cleanup_session = session_id.clone();
        let cleanup_token = token.clone();
        let handle = tokio::spawn(async move {
            future.await;
            inner.remove_active_if(&cleanup_session, &cleanup_token);
        });
        self.inner.tasks.lock().expect("tasks").push(handle);
    }

    /// The chat session that receives the result: saved on the run, then scope, then default.
    pub fn resolve_parent(
        &self,
        scope: &DelegateScope,
        saved: Option<&str>,
    ) -> Result<String, StorageError> {
        if let Some(id) = saved.filter(|value| !value.is_empty()) {
            return Ok(id.to_owned());
        }
        if let Some(id) = scope
            .parent_session_id
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            return Ok(id.to_owned());
        }
        if let Some(id) = self
            .inner
            .profile_agent_id
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            return Ok(id.to_owned());
        }
        let store = open_store(&self.inner.data_dir)?;
        store
            .default_session_id()
            .map_err(|error| StorageError::Schema(error.to_string()))
    }

    pub(super) fn resolve_parent_default(&self) -> Result<String, StorageError> {
        let scope = self.inner.scope.clone();
        self.resolve_parent(&scope, None)
    }

    pub async fn handle(&self, action: &str, input: &Value) -> DelegateTaskResult {
        let scope = DelegateScope::current().unwrap_or_else(|| self.inner.scope.clone());
        super::actions::handle(self, action, input, &scope).await
    }

    pub async fn handle_with_scope(
        &self,
        action: &str,
        input: &Value,
        scope: &DelegateScope,
    ) -> DelegateTaskResult {
        super::actions::handle(self, action, input, scope).await
    }

    /// Continues the runs left in flight or awaiting delivery by a previous process.
    pub fn resume_runs(
        &self,
        filter: impl Fn(&SubagentRun) -> bool,
    ) -> Result<usize, StorageError> {
        let data_dir = self.inner.data_dir.clone();
        let mut resumed = 0;
        for mut run in list_subagent_runs(&data_dir)? {
            if !filter(&run) {
                continue;
            }
            if self.is_active(&run.session_id) {
                continue;
            }
            let Some(session) = get_session(&data_dir, &run.session_id, &run.owner)? else {
                let _ = clear_subagent_run(&data_dir, &run.session_id, Some(&run.run_id));
                let _ = clear_turn_checkpoint(
                    &data_dir,
                    &format!("session-{}", run.session_id),
                    Some(&run.run_id),
                );
                continue;
            };
            let parent =
                self.resolve_parent(&self.inner.scope, run.parent_session_id.as_deref())?;
            run.parent_session_id = Some(parent.clone());
            resumed += 1;
            let token = CancelToken::new();
            let runtime = self.clone();
            let session_id = session.id.clone();
            let session_name = session.name.clone();
            let task_token = token.clone();
            let future = async move {
                if run.goal_mode {
                    lifecycle::run_goal_session(&runtime, session, run, true, task_token).await;
                } else {
                    lifecycle::run_session(&runtime, session, run, true, task_token).await;
                }
            };
            self.spawn_worker(session_id, session_name, parent, token, future);
        }
        Ok(resumed)
    }

    pub fn sweep_expired(&self) -> Result<Vec<String>, StorageError> {
        self.sweep_expired_hours(self.inner.ttl_hours)
    }

    pub fn sweep_expired_hours(&self, ttl_hours: u64) -> Result<Vec<String>, StorageError> {
        sweep_expired_sessions(&self.inner.data_dir, (ttl_hours as i64) * 3_600_000)
    }

    pub fn abort_workers(&self) {
        let active = self.inner.active.lock().expect("active runs");
        for run in active.values() {
            run.token.cancel(super::state::PAUSED_FOR_SHUTDOWN);
        }
    }

    pub async fn drain(&self) {
        self.abort_workers();
        loop {
            let handles: Vec<JoinHandle<()>> = {
                let mut tasks = self.inner.tasks.lock().expect("tasks");
                std::mem::take(&mut *tasks)
            };
            if handles.is_empty() {
                break;
            }
            for handle in handles {
                let _ = handle.await;
            }
        }
    }
}
