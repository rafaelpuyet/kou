//! Routine lifecycle hooks used by chat deletion, restore and profile binding.
use std::path::Path;

use chrono::{DateTime, Local};
use serde::{Deserialize, Serialize};

use super::RoutineError;
use super::jobs::can_choose_routine_profile;
use super::model::RoutineJob;
use super::schedule::Schedule;
use super::store::{load_routine_jobs, save_routine_jobs};
use super::time::iso_from;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedRoutine {
    pub record: RoutineJob,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
}

fn state_raw(data_dir: &Path, name: &str) -> Result<Option<String>, RoutineError> {
    super::state::read_raw_state(data_dir, name)
}

/// Same effect as editing the routine from chat. An empty profile follows the bound session again.
pub fn set_routine_profile(
    data_dir: &Path,
    name: &str,
    profile: &str,
) -> Result<Option<Vec<RoutineJob>>, RoutineError> {
    let mut records = load_routine_jobs(data_dir)?;
    let Some(record) = records.iter_mut().find(|job| job.name == name) else {
        return Ok(None);
    };
    if !can_choose_routine_profile(record) {
        return Ok(None);
    }
    let current = record.profile.as_deref().unwrap_or("");
    if current == profile {
        return Ok(Some(records));
    }
    if profile.is_empty() {
        record.profile = None;
    } else {
        record.profile = Some(profile.to_owned());
    }
    record.updated_at = super::time::now_iso();
    save_routine_jobs(data_dir, &records)?;
    Ok(Some(records))
}

/// Removes the non-system routines bound to a session, with their state, returning them for the trash.
pub fn take_routines(data_dir: &Path, session_id: &str) -> Result<Vec<SavedRoutine>, RoutineError> {
    let records = load_routine_jobs(data_dir)?;
    let doomed: Vec<RoutineJob> = records
        .iter()
        .filter(|record| record.session_id.as_deref() == Some(session_id) && !record.is_system())
        .cloned()
        .collect();
    if doomed.is_empty() {
        return Ok(Vec::new());
    }
    let mut saved = Vec::with_capacity(doomed.len());
    for record in &doomed {
        let state = state_raw(data_dir, &record.name)?;
        saved.push(SavedRoutine {
            record: record.clone(),
            state,
        });
    }
    let remaining: Vec<RoutineJob> = records
        .into_iter()
        .filter(|record| record.session_id.as_deref() != Some(session_id) || record.is_system())
        .collect();
    save_routine_jobs(data_dir, &remaining)?;
    for record in &doomed {
        let _ = super::state::delete_state(data_dir, &record.name);
    }
    Ok(saved)
}

fn copy_name_matches(base: &str, candidate: &str) -> bool {
    let Some(rest) = candidate.strip_prefix(base) else {
        return false;
    };
    let Some(suffix) = rest.strip_prefix('-') else {
        return false;
    };
    !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
}

fn already_restored(records: &[RoutineJob], record: &RoutineJob, names: &[String]) -> bool {
    records.iter().any(|job| {
        job.session_id == record.session_id
            && job.created_at == record.created_at
            && (job.name == record.name
                || (copy_name_matches(&record.name, &job.name) && !names.contains(&job.name)))
    })
}

/// Restored routines start counting now, so occurrences missed meanwhile never run.
pub fn restore_routines(data_dir: &Path, items: &[SavedRoutine]) -> Result<(), RoutineError> {
    restore_routines_at(data_dir, items, Local::now())
}

pub fn restore_routines_at(
    data_dir: &Path,
    items: &[SavedRoutine],
    now: DateTime<Local>,
) -> Result<(), RoutineError> {
    if items.is_empty() {
        return Ok(());
    }
    let mut records = load_routine_jobs(data_dir)?;
    let names: Vec<String> = items.iter().map(|item| item.record.name.clone()).collect();
    let now_iso = iso_from(now);
    let now_ms = now.timestamp_millis();
    for item in items {
        let record = &item.record;
        if already_restored(&records, record, &names) {
            continue;
        }
        let base = record.name.clone();
        let mut name = base.clone();
        let mut copy = 2;
        while records.iter().any(|job| job.name == name) {
            name = format!("{base}-{copy}");
            copy += 1;
        }
        let missed = matches!(
            &record.schedule,
            Schedule::Once { run_at }
                if super::time::parse_iso_millis(run_at).is_some_and(|at| at <= now_ms)
        );
        if let Some(state) = &item.state {
            super::state::restore_raw_state(data_dir, &name, state)?;
        }
        let mut restored = record.clone();
        restored.name = name;
        restored.updated_at = now_iso.clone();
        if missed {
            restored.paused = true;
        }
        records.push(restored);
    }
    save_routine_jobs(data_dir, &records)
}
