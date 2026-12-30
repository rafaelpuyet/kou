use std::collections::BTreeSet;
use std::path::Path;

use chrono::{DateTime, Local};

use super::super::defaults::{DREAMING_NAME, JOURNAL_CLOSE_NAME};
use super::super::executions::read_executions;
use super::super::model::RoutineJob;
use super::super::registry_catchup;
use super::super::schedule::{Schedule, compute_next_run_at, compute_previous_run_at};
use super::super::store::routine_job_version;
use super::super::time::{iso_from, parse_iso_millis};
use super::outcome::JobStatus;
use super::{Entry, RoutineScheduler};

pub(super) use super::super::registry_catchup::local_from_millis;

impl RoutineScheduler {
    pub fn sync(&mut self, records: &[RoutineJob]) {
        self.sync_at(records, Local::now());
    }

    /// Mirrors the stored active set into the plan: register, adopt or drop each job.
    pub fn sync_at(&mut self, records: &[RoutineJob], now: DateTime<Local>) {
        let mut planned = BTreeSet::new();
        for job in records {
            if job.paused || job.notifications.is_some() {
                continue;
            }
            let name = job.name.trim().to_owned();
            if name.is_empty() {
                continue;
            }
            if job.is_internal()
                && !self.native_routines.contains_key(&name)
                && !self.allowed_internal.contains(&name)
            {
                continue;
            }
            planned.insert(name.clone());
            let schedule = job.schedule.clone();
            let since = parse_iso_millis(&job.updated_at);
            let version =
                matches!(schedule, Schedule::Once { .. }).then(|| routine_job_version(job));
            let after = (name == DREAMING_NAME).then(|| JOURNAL_CLOSE_NAME.to_owned());
            let session_id = job
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            if let Some(existing) = self.entries.get_mut(&name) {
                let same_schedule = existing.schedule == schedule;
                let replacement = version != existing.version;
                existing.job = job.clone();
                existing.schedule = schedule.clone();
                existing.version = version;
                if since.is_some() {
                    existing.since = since;
                }
                existing.after = after;
                existing.session_id = session_id;
                if self.started
                    && (!same_schedule
                        || (replacement
                            && matches!(schedule, Schedule::Once { .. })
                            && existing.next_run_at.is_none()))
                {
                    existing.next_run_at = compute_next_run_at(&schedule, now);
                }
            } else {
                let next_run_at = if self.started {
                    compute_next_run_at(&schedule, now)
                } else {
                    None
                };
                self.entries.insert(
                    name.clone(),
                    Entry {
                        name,
                        job: job.clone(),
                        schedule,
                        version,
                        session_id,
                        after,
                        since,
                        finished_at: None,
                        running: false,
                        runs: 0,
                        last_run: None,
                        last_ok: None,
                        last_error: None,
                        next_run_at,
                        catch_up_pending: false,
                    },
                );
            }
        }
        let stale: Vec<String> = self
            .entries
            .keys()
            .filter(|name| !planned.contains(*name))
            .cloned()
            .collect();
        for name in stale {
            self.entries.remove(&name);
        }
    }

    pub fn start(&mut self) {
        self.start_at(Local::now());
    }

    pub fn start_at(&mut self, now: DateTime<Local>) {
        if self.started {
            return;
        }
        for entry in self.entries.values_mut() {
            entry.next_run_at = compute_next_run_at(&entry.schedule, now);
            entry.catch_up_pending = true;
        }
        self.started = true;
        self.stopped = false;
    }

    pub fn stop(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        self.started = false;
    }

    pub fn list_status(&self) -> Vec<JobStatus> {
        self.entries
            .values()
            .map(|entry| JobStatus {
                name: entry.name.clone(),
                running: entry.running,
                runs: entry.runs,
                last_run: entry.last_run.clone(),
                last_ok: entry.last_ok,
                last_error: entry.last_error.clone(),
                next_run_at: entry.next_run_at.map(iso_from),
            })
            .collect()
    }

    pub fn next_run_at(&self, name: &str) -> Option<DateTime<Local>> {
        self.entries.get(name).and_then(|entry| entry.next_run_at)
    }

    pub(super) fn succeeded_today(&self, name: &str, now: DateTime<Local>) -> bool {
        let Some(entry) = self.entries.get(name) else {
            return false;
        };
        if entry.running {
            return false;
        }
        let due = compute_previous_run_at(&entry.schedule, now);
        if name == JOURNAL_CLOSE_NAME
            && self.journal_ready.is_some()
            && let Some(due) = due
        {
            let midnight = due
                .date_naive()
                .and_hms_opt(0, 0, 0)
                .map(super::super::time::resolve_local)
                .map(|value| value.timestamp_millis());
            if let Some(midnight) = midnight
                && let Ok(Some(next_day)) = super::super::executions::run_db(&self.data_dir, |db| {
                    use rusqlite::OptionalExtension;
                    Ok(db
                        .query_row(
                            "SELECT next_day FROM journal_progress WHERE id = 1",
                            [],
                            |row| row.get::<_, i64>(0),
                        )
                        .optional()?)
                })
            {
                return next_day >= midnight;
            }
        }
        let due = due.map(|date| date.timestamp_millis()).unwrap_or(0);
        if let Some(last_run) = &entry.last_run {
            return entry.last_ok == Some(true)
                && parse_iso_millis(last_run).is_some_and(|ms| ms >= due);
        }
        let Ok(history) = read_executions(&self.data_dir, 1, Some(name), 0) else {
            return false;
        };
        let Some(last) = history.last() else {
            return false;
        };
        last.ok && parse_iso_millis(&last.started_at).is_some_and(|ms| ms >= due)
    }
}

pub(super) fn resolve_catch_up(data_dir: &Path, entry: &mut Entry, now: DateTime<Local>) {
    if let Some(next) = registry_catchup::resolve_catch_up(
        data_dir,
        &entry.name,
        &entry.schedule,
        entry.since,
        &mut entry.catch_up_pending,
        entry.running,
        now,
    ) {
        entry.next_run_at = Some(next);
    }
}
