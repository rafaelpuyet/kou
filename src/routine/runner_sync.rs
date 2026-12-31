//! Mirrors stored routine records into the live scheduler plan.
use std::collections::BTreeSet;

use chrono::Local;

use super::defaults::JOURNAL_CLOSE_NAME;
use super::model::RoutineJob;
use super::native::{
    NativeRoutines, create_native_routines, ensure_journal_progress, journal_schedule,
    parse_created_at,
};
use super::runner_types::RoutineSyncDeps;
use super::scheduler::RoutineScheduler;

/// Records that may enter the clock plan, excluding paused jobs, notification intakes and
/// internal jobs without a native handler.
pub fn runnable_records(
    records: &[RoutineJob],
    native_routines: &BTreeSet<String>,
) -> Vec<RoutineJob> {
    filter_runnable(records, |name| native_routines.contains(name))
}

pub fn runnable_records_with_native(
    records: &[RoutineJob],
    native_routines: &NativeRoutines,
) -> Vec<RoutineJob> {
    filter_runnable(records, |name| native_routines.contains_key(name))
}

fn filter_runnable(records: &[RoutineJob], is_native: impl Fn(&str) -> bool) -> Vec<RoutineJob> {
    records
        .iter()
        .filter(|job| {
            if job.paused || job.notifications.is_some() {
                return false;
            }
            let name = job.name.trim();
            if name.is_empty() {
                return false;
            }
            !job.is_internal() || is_native(name)
        })
        .cloned()
        .collect()
}

fn seed_journal_progress(records: &[RoutineJob], data_dir: &std::path::Path) {
    let Some(job) = records.iter().find(|job| job.name == JOURNAL_CLOSE_NAME) else {
        return;
    };
    let created = parse_created_at(Some(job.created_at.as_str()));
    let _ = ensure_journal_progress(data_dir, created, Local::now());
}

pub fn sync_routine_registry(
    scheduler: &mut RoutineScheduler,
    records: &[RoutineJob],
    deps: &RoutineSyncDeps,
    native_routines: &BTreeSet<String>,
) {
    scheduler.set_allowed_internal_routines(native_routines.iter().cloned());
    scheduler.set_journal_ready(Some(journal_schedule(&deps.data_dir)));
    seed_journal_progress(records, &deps.data_dir);
    scheduler.sync(&runnable_records(records, native_routines));
}

pub fn sync_routine_registry_with_native(
    scheduler: &mut RoutineScheduler,
    records: &[RoutineJob],
    deps: &RoutineSyncDeps,
    native_routines: &NativeRoutines,
) {
    scheduler.set_native_routines(native_routines.clone());
    scheduler.set_journal_ready(Some(journal_schedule(&deps.data_dir)));
    seed_journal_progress(records, &deps.data_dir);
    scheduler.sync(&runnable_records_with_native(records, native_routines));
}

pub fn sync_routine_registry_default(
    scheduler: &mut RoutineScheduler,
    records: &[RoutineJob],
    deps: &RoutineSyncDeps,
) {
    let native = create_native_routines(&deps.data_dir, None);
    sync_routine_registry_with_native(scheduler, records, deps, &native);
}
