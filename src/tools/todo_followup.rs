//! Todo follow-up scheduler: ticks due items and records success or retry state.
mod model;
mod rules;

pub use model::{
    TODO_FOLLOWUP_DAILY_MS, TODO_FOLLOWUP_DEADLINE_LEAD_MS, TODO_FOLLOWUP_DEFAULT_MS,
    TODO_FOLLOWUP_INTERVAL_MS, TODO_FOLLOWUP_MESSAGE_NAME, TODO_FOLLOWUP_RETRY_BASE_MS,
    TODO_FOLLOWUP_RETRY_MAX_MS, TodoFollowupItemState, TodoFollowupState, load_todo_followup_state,
    parse_iso_timestamp, parse_state, save_todo_followup_state, todo_followup_notice,
    todo_followup_retry_delay, todo_followup_state_file,
};
pub use rules::{ReviewSnapshot, is_due, select_due_items, snapshot_of};

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FollowupMessage {
    pub id: String,
    pub user: String,
    pub channel: String,
    pub session_id: String,
    pub name: String,
    pub text: String,
}

pub type FollowupSchedule =
    Arc<dyn Fn(FollowupMessage) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;
pub type SessionExistsCheck = Arc<dyn Fn(&str) -> bool + Send + Sync>;

pub struct TodoFollowupScheduler {
    pub data_dir: PathBuf,
    pub channel: String,
    pub user: String,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub schedule: FollowupSchedule,
    pub session_exists: Option<SessionExistsCheck>,
    stopped: AtomicBool,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl TodoFollowupScheduler {
    pub fn new(data_dir: impl Into<PathBuf>, schedule: FollowupSchedule) -> Self {
        TodoFollowupScheduler {
            data_dir: data_dir.into(),
            channel: "internal".to_owned(),
            user: "me".to_owned(),
            now: Arc::new(|| chrono::Utc::now().timestamp_millis()),
            schedule,
            session_exists: None,
            stopped: AtomicBool::new(false),
            task: Mutex::new(None),
        }
    }

    pub fn with_now(mut self, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        self.now = now;
        self
    }

    pub fn with_session_exists(mut self, exists: SessionExistsCheck) -> Self {
        self.session_exists = Some(exists);
        self
    }

    pub fn with_channel(mut self, channel: impl Into<String>) -> Self {
        self.channel = channel.into();
        self
    }

    pub fn with_user(mut self, user: impl Into<String>) -> Self {
        self.user = user.into();
        self
    }

    fn now_ms(&self) -> i64 {
        (self.now)()
    }

    fn exists(&self, session_id: &str) -> bool {
        match &self.session_exists {
            Some(check) => check(session_id),
            None => model::session_exists(&self.data_dir, session_id),
        }
    }

    pub async fn tick(&self) -> Result<(), String> {
        if self.stopped.load(Ordering::SeqCst) {
            return Ok(());
        }
        let by_id = {
            let _guard = model::STATE_LOCK
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let by_id = rules::items_by_id(&self.data_dir).map_err(|error| error.to_string())?;
            let path = model::todo_followup_state_file(&self.data_dir);
            let mut state = model::read_state(&path);
            if rules::prune_state(&mut state, &by_id) {
                model::write_state(&path, &state).map_err(|error| error.to_string())?;
            }
            by_id
        };
        let state = load_todo_followup_state(&self.data_dir);
        let now = self.now_ms();
        let default_id = model::default_session_id(&self.data_dir);
        let mut groups: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for item in by_id.values() {
            if !rules::is_due(item, state.items.get(&item.id), now) {
                continue;
            }
            groups
                .entry(rules::session_of(item, &default_id))
                .or_default()
                .push(item.id.clone());
        }
        for (session_id, ids) in groups {
            if self.stopped.load(Ordering::SeqCst) {
                break;
            }
            self.run_session(&session_id, &ids).await?;
        }
        Ok(())
    }

    async fn run_session(&self, session_id: &str, candidate_ids: &[String]) -> Result<(), String> {
        let selected = rules::select_due_items(
            &self.data_dir,
            session_id,
            Some(candidate_ids),
            self.now_ms(),
        )
        .map_err(|error| error.to_string())?;
        if selected.is_empty() || self.stopped.load(Ordering::SeqCst) {
            return Ok(());
        }
        if !self.exists(session_id) {
            return Ok(());
        }
        let ids: Vec<String> = selected.iter().map(|item| item.id.clone()).collect();
        let current =
            rules::select_due_items(&self.data_dir, session_id, Some(&ids), self.now_ms())
                .map_err(|error| error.to_string())?;
        if current.len() != ids.len() || !self.exists(session_id) {
            return Ok(());
        }
        let snapshots = rules::snapshot_of(&current);
        let message = FollowupMessage {
            id: format!("todo-followup-{}", uuid_like()),
            user: self.user.clone(),
            channel: self.channel.clone(),
            session_id: session_id.to_owned(),
            name: TODO_FOLLOWUP_MESSAGE_NAME.to_owned(),
            text: model::todo_followup_notice(&ids),
        };
        let result = (self.schedule)(message).await;
        let now = self.now_ms();
        match result {
            Ok(()) => rules::mark_success(&self.data_dir, &ids, &snapshots, now)
                .map_err(|error| error.to_string()),
            Err(error) => {
                crate::log_warn!("[todo-followup] review failed: {error}");
                rules::mark_failure(&self.data_dir, &ids, now).map_err(|error| error.to_string())
            }
        }
    }

    pub fn start(self: &Arc<Self>) {
        self.stopped.store(false, Ordering::SeqCst);
        let mut task = self
            .task
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if task.is_some() {
            return;
        }
        let scheduler = self.clone();
        *task = Some(tokio::spawn(async move {
            loop {
                if scheduler.stopped.load(Ordering::SeqCst) {
                    break;
                }
                if let Err(error) = scheduler.tick().await {
                    crate::log_warn!("[todo-followup] check failed: {error}");
                }
                tokio::time::sleep(std::time::Duration::from_millis(TODO_FOLLOWUP_INTERVAL_MS))
                    .await;
            }
        }));
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        let handle = self
            .task
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(handle) = handle {
            handle.abort();
        }
    }
}

fn uuid_like() -> String {
    use rand::Rng;
    let mut rng = rand::rng();
    let bytes: [u8; 16] = rng.random();
    let mut out = String::with_capacity(32);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}
