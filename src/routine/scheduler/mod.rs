mod outcome;
mod plan;
mod runner;
mod tick;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use chrono::{DateTime, Local};

use super::model::RoutineJob;
use super::native::{JournalReadyFn, NativeJobFn, NativeRoutines};
use super::schedule::Schedule;

pub use outcome::{JobOutcome, JobStatus, RunOutcome, TickReport};
pub use runner::RoutineRunner;
pub use tick::{FinishedRun, RunFuture};

struct Entry {
    name: String,
    job: RoutineJob,
    schedule: Schedule,
    version: Option<String>,
    session_id: Option<String>,
    after: Option<String>,
    since: Option<i64>,
    finished_at: Option<i64>,
    running: bool,
    runs: u32,
    last_run: Option<String>,
    last_ok: Option<bool>,
    last_error: Option<String>,
    next_run_at: Option<DateTime<Local>>,
    catch_up_pending: bool,
}

struct Due {
    name: String,
    scheduled_at: DateTime<Local>,
    after: Option<String>,
}

pub struct RoutineScheduler {
    data_dir: PathBuf,
    runner: Arc<dyn RoutineRunner>,
    entries: BTreeMap<String, Entry>,
    native_routines: NativeRoutines,
    allowed_internal: std::collections::BTreeSet<String>,
    journal_ready: Option<JournalReadyFn>,
    started: bool,
    stopped: bool,
    lock_stale_ms: i64,
    waiting: Vec<Due>,
}

impl RoutineScheduler {
    pub fn new(data_dir: impl Into<PathBuf>, runner: Arc<dyn RoutineRunner>) -> Self {
        Self {
            data_dir: data_dir.into(),
            runner,
            entries: BTreeMap::new(),
            native_routines: NativeRoutines::new(),
            allowed_internal: std::collections::BTreeSet::new(),
            journal_ready: None,
            started: false,
            stopped: false,
            lock_stale_ms: super::lock::DEFAULT_LOCK_STALE_MS,
            waiting: Vec::new(),
        }
    }

    pub fn with_lock_stale_ms(mut self, stale_ms: i64) -> Self {
        self.lock_stale_ms = stale_ms;
        self
    }

    pub fn with_native_routines(mut self, routines: NativeRoutines) -> Self {
        self.native_routines = routines;
        self
    }

    pub fn set_native_routines(&mut self, routines: NativeRoutines) {
        self.native_routines = routines;
    }

    pub fn allow_internal_routines(mut self, names: impl IntoIterator<Item = String>) -> Self {
        self.allowed_internal.extend(names);
        self
    }

    pub fn set_allowed_internal_routines(&mut self, names: impl IntoIterator<Item = String>) {
        self.allowed_internal = names.into_iter().collect();
    }

    pub fn with_journal_ready(mut self, ready: JournalReadyFn) -> Self {
        self.journal_ready = Some(ready);
        self
    }

    pub fn set_journal_ready(&mut self, ready: Option<JournalReadyFn>) {
        self.journal_ready = ready;
    }

    pub fn native_handler(&self, name: &str) -> Option<NativeJobFn> {
        self.native_routines.get(name).cloned()
    }
}
