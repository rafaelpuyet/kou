use std::collections::BTreeSet;
use std::panic::AssertUnwindSafe;
use std::time::Instant;

use chrono::{DateTime, Local};
use futures_util::stream::{FuturesUnordered, StreamExt};
use futures_util::{FutureExt, future::BoxFuture};

use super::super::RoutineError;
use super::super::executions::{RoutineExecution, append_execution};
use super::super::lock::acquire_tick_lock;
use super::super::native::execute_internal_routine;
use super::super::one_shot::complete_one_shot;
use super::super::schedule::{Schedule, compute_next_run_at, compute_previous_run_at};
use super::super::sessions::manual_routine_running;
use super::super::time::iso_from;
use super::outcome::{JobOutcome, RunOutcome, TickReport};
use super::plan::{local_from_millis, resolve_catch_up};
use super::{Due, RoutineScheduler};

/// A run in flight. It does not borrow the scheduler, so others start and finish meanwhile.
pub type RunFuture = BoxFuture<'static, FinishedRun>;

pub struct FinishedRun {
    pub name: String,
    pub session_id: Option<String>,
    started: DateTime<Local>,
    ended: DateTime<Local>,
    scheduled_at: Option<DateTime<Local>>,
    preserve_one_shot: bool,
    schedule: Schedule,
    version: Option<String>,
    outcome: JobOutcome,
}

impl RoutineScheduler {
    pub async fn tick_once(&mut self) -> Result<TickReport, RoutineError> {
        let now = Local::now();
        self.tick_at(now).await
    }

    /// Runs everything due and waits for it; the server uses `begin_tick` and `finish` instead.
    pub async fn tick_at(&mut self, now: DateTime<Local>) -> Result<TickReport, RoutineError> {
        let Some(started) = self.begin_tick(now)? else {
            return Ok(TickReport {
                locked: true,
                outcomes: Vec::new(),
            });
        };
        let mut running: FuturesUnordered<RunFuture> = started.into_iter().collect();
        let mut outcomes = Vec::new();
        let mut first_error = None;
        while let Some(finished) = running.next().await {
            let (outcome, released) = self.finish(finished);
            running.extend(released);
            match outcome {
                Ok(outcome) => outcomes.push(outcome),
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(TickReport {
                locked: false,
                outcomes,
            }),
        }
    }

    /// Plans what is due and starts it; `None` when another process is planning.
    pub fn begin_tick(
        &mut self,
        now: DateTime<Local>,
    ) -> Result<Option<Vec<RunFuture>>, RoutineError> {
        if !self.started {
            return Ok(Some(Vec::new()));
        }
        let Some(lock) = acquire_tick_lock(&self.data_dir, self.lock_stale_ms)? else {
            return Ok(None);
        };
        let names: Vec<String> = self.entries.keys().cloned().collect();
        for name in &names {
            if let Some(entry) = self.entries.get_mut(name) {
                resolve_catch_up(&self.data_dir, entry, now);
            }
        }
        let journal_ready = self.journal_ready.clone();
        if let Some(entry) = self
            .entries
            .get_mut(super::super::defaults::JOURNAL_CLOSE_NAME)
            && !entry.running
            && let Some(ready) = journal_ready
            && let Some(latest) = compute_previous_run_at(&entry.schedule, now)
        {
            entry.next_run_at = if ready(latest, now) {
                Some(latest)
            } else {
                compute_next_run_at(&entry.schedule, now)
            };
        }
        let mut due = Vec::new();
        for name in &names {
            let Some(entry) = self.entries.get(name) else {
                continue;
            };
            if entry.running || manual_routine_running(&self.data_dir, name) {
                continue;
            }
            let Some(next) = entry.next_run_at else {
                continue;
            };
            if next > now {
                continue;
            }
            if let Some(prerequisite) = entry.after.as_ref().and_then(|name| self.entries.get(name))
                && prerequisite.running
            {
                continue;
            }
            let schedule = entry.schedule.clone();
            let after = entry.after.clone();
            let base = compute_previous_run_at(&schedule, now).unwrap_or(next);
            let mut scheduled_at = base;
            let updated_next = if let Schedule::Interval { ms } = &schedule {
                if *ms > 0 {
                    let now_ms = now.timestamp_millis();
                    let elapsed = now_ms - scheduled_at.timestamp_millis();
                    let aligned_ms = now_ms - elapsed.rem_euclid(*ms);
                    if let Some(aligned) = local_from_millis(aligned_ms) {
                        scheduled_at = aligned;
                    }
                    local_from_millis(aligned_ms + *ms)
                } else {
                    compute_next_run_at(&schedule, now)
                }
            } else if matches!(schedule, Schedule::Once { .. }) {
                None
            } else {
                compute_next_run_at(&schedule, now)
            };
            if let Some(entry) = self.entries.get_mut(name) {
                entry.next_run_at = updated_next;
            }
            due.push(Due {
                name: name.clone(),
                scheduled_at,
                after,
            });
        }
        for item in &due {
            if let Some(entry) = self.entries.get_mut(&item.name) {
                entry.running = true;
            }
        }
        drop(lock);

        let batch: BTreeSet<String> = due.iter().map(|item| item.name.clone()).collect();
        let (dependent, independent): (Vec<Due>, Vec<Due>) =
            due.into_iter().partition(|item| item.after.is_some());
        let mut ready = Vec::new();
        for item in dependent {
            let prerequisite = item.after.clone().unwrap_or_default();
            if batch.contains(&prerequisite) {
                self.waiting.push(item);
            } else if self.succeeded_today(&prerequisite, now) {
                ready.push(item);
            } else {
                self.postpone(&item, now);
            }
        }
        let mut started = Vec::new();
        for item in independent.into_iter().chain(ready) {
            started.extend(self.launch_reserved(&item, now));
        }
        Ok(Some(started))
    }

    fn postpone(&mut self, item: &Due, now: DateTime<Local>) {
        if let Some(entry) = self.entries.get_mut(&item.name) {
            entry.running = false;
            entry.next_run_at =
                compute_previous_run_at(&entry.schedule, now).or(Some(item.scheduled_at));
        }
    }

    fn launch_reserved(&mut self, item: &Due, now: DateTime<Local>) -> Vec<RunFuture> {
        let manual = manual_routine_running(&self.data_dir, &item.name);
        if let Some(entry) = self.entries.get_mut(&item.name) {
            if self.started && !manual {
                return self
                    .launch(&item.name, Some(item.scheduled_at), false, now)
                    .into_iter()
                    .collect();
            }
            entry.running = false;
            if manual {
                entry.next_run_at = Some(item.scheduled_at);
            }
        }
        self.release(&item.name, false, now)
    }

    /// Starts or postpones what was waiting for this routine.
    fn release(&mut self, name: &str, ok: bool, now: DateTime<Local>) -> Vec<RunFuture> {
        let (released, waiting) = std::mem::take(&mut self.waiting)
            .into_iter()
            .partition(|item| item.after.as_deref() == Some(name));
        self.waiting = waiting;
        let released: Vec<Due> = released;
        let mut started = Vec::new();
        for item in released {
            if ok {
                started.extend(self.launch_reserved(&item, now));
            } else {
                self.postpone(&item, now);
            }
        }
        started
    }

    pub async fn run_now(&mut self, name: &str) -> Result<RunOutcome, RoutineError> {
        let now = Local::now();
        self.run_now_at(name, now).await
    }

    pub async fn run_now_at(
        &mut self,
        name: &str,
        now: DateTime<Local>,
    ) -> Result<RunOutcome, RoutineError> {
        match self.begin_run(name, false, now)? {
            Some(run) => self.finish(run.await).0,
            None => Ok(RunOutcome::skipped(name)),
        }
    }

    /// Starts one routine outside its schedule; `None` when it is already running.
    pub fn begin_run(
        &mut self,
        name: &str,
        preserve_one_shot: bool,
        now: DateTime<Local>,
    ) -> Result<Option<RunFuture>, RoutineError> {
        let Some(entry) = self.entries.get(name) else {
            return Err(RoutineError::Invalid(format!("unknown job: {name}")));
        };
        if self.stopped || entry.running || manual_routine_running(&self.data_dir, name) {
            return Ok(None);
        }
        let schedule = entry.schedule.clone();
        if !matches!(schedule, Schedule::Once { .. })
            && let Some(next) = entry.next_run_at
            && next <= now
        {
            let next_run = compute_next_run_at(&schedule, now);
            if let Some(entry) = self.entries.get_mut(name) {
                entry.next_run_at = next_run;
            }
        }
        Ok(self.launch(name, None, preserve_one_shot, now))
    }

    fn launch(
        &mut self,
        name: &str,
        scheduled_at: Option<DateTime<Local>>,
        preserve_one_shot: bool,
        now: DateTime<Local>,
    ) -> Option<RunFuture> {
        let entry = self.entries.get_mut(name)?;
        entry.running = true;
        entry.runs += 1;
        entry.last_run = Some(iso_from(now));
        let job = entry.job.clone();
        let handler = job
            .is_internal()
            .then(|| self.native_routines.get(name).cloned())
            .flatten();
        let runner = self.runner.clone();
        let mut finished = FinishedRun {
            name: name.to_owned(),
            started: now,
            ended: now,
            scheduled_at,
            preserve_one_shot,
            schedule: entry.schedule.clone(),
            version: entry.version.clone(),
            session_id: entry.session_id.clone(),
            outcome: JobOutcome::runtime_error("the routine run stopped unexpectedly"),
        };
        let clock = Instant::now();
        Some(Box::pin(async move {
            let run = async {
                match handler {
                    Some(handler) => execute_internal_routine(&handler, scheduled_at).await,
                    None => runner.run(job, scheduled_at).await,
                }
            };
            if let Ok(outcome) = AssertUnwindSafe(run).catch_unwind().await {
                finished.outcome = outcome;
            }
            finished.ended = now + clock.elapsed();
            finished
        }))
    }

    /// Records a finished run and starts what was waiting for it.
    pub fn finish(
        &mut self,
        run: FinishedRun,
    ) -> (Result<RunOutcome, RoutineError>, Vec<RunFuture>) {
        let mut outcome = RunOutcome {
            scheduled_at: run.scheduled_at,
            ..RunOutcome::skipped(&run.name)
        };
        let mut exhausted_run = false;
        match run.outcome {
            JobOutcome::Success { result, summary } => {
                outcome.skipped = false;
                outcome.ok = true;
                outcome.result = result;
                outcome.summary = summary;
            }
            JobOutcome::Skipped { reason } => outcome.skip_reason = Some(reason),
            JobOutcome::Failed {
                failure_kind,
                error,
                summary,
                exhausted,
            } => {
                outcome.skipped = false;
                outcome.failure_kind = Some(failure_kind);
                outcome.error = Some(error);
                outcome.summary = summary;
                exhausted_run = exhausted;
            }
        }
        let current = self.entries.get_mut(&run.name);
        let next_run_at = current.as_ref().and_then(|entry| entry.next_run_at);
        let mut replaced = true;
        if let Some(entry) = current {
            entry.last_ok = (!outcome.skipped).then_some(outcome.ok);
            entry.last_error = outcome.error.clone();
            entry.running = false;
            entry.finished_at = Some(run.ended.timestamp_millis());
            replaced = entry.version != run.version;
        }
        let execution = RoutineExecution {
            job: run.name.clone(),
            started_at: iso_from(run.started),
            ended_at: iso_from(run.ended),
            ok: outcome.ok,
            result: outcome.result.clone(),
            summary: outcome.summary.clone(),
            failure_kind: outcome.failure_kind.clone(),
            error: outcome.error.clone(),
            skip_reason: outcome.skip_reason.clone(),
            next_run_at: next_run_at.map(iso_from),
            scheduled_at: run.scheduled_at.map(iso_from),
            session_id: run.session_id,
        };
        let one_shot_complete = matches!(run.schedule, Schedule::Once { .. })
            && (outcome.ok || exhausted_run)
            && !run.preserve_one_shot;
        let recorded = match &run.version {
            Some(version) if one_shot_complete => {
                complete_one_shot(&self.data_dir, version, &execution)
            }
            _ => append_execution(&self.data_dir, &execution),
        };
        if one_shot_complete && !replaced {
            self.entries.remove(&run.name);
        }
        let released = self.release(&run.name, outcome.ok, run.ended);
        (recorded.map(|()| outcome), released)
    }
}
