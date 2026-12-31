use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use chrono::{DateTime, Local};

use super::defaults::default_routine_records;
use super::model::{RoutineJob, RoutineJobDef, RoutineJobPatch};
use super::normalize::parse_jobs_json;
use super::schedule::{self, Schedule};
use super::state::delete_state;
use super::time::now_iso;
use super::validate::{define_routine_job, job_def_from_job};
use super::{RoutineError, system_routine_message};

static STORE_LOCK: Mutex<()> = Mutex::new(());

fn lock_store() -> MutexGuard<'static, ()> {
    STORE_LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

fn invalid(message: impl Into<String>) -> RoutineError {
    RoutineError::Invalid(message.into())
}

pub fn routine_jobs_file(data_dir: &Path) -> PathBuf {
    data_dir.join("cron").join("jobs.json")
}

fn backup_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".bak");
    PathBuf::from(name)
}

fn ensure_jobs_file(data_dir: &Path) -> Result<PathBuf, RoutineError> {
    let path = routine_jobs_file(data_dir);
    match fs::read_to_string(&path) {
        Ok(_) => Ok(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            crate::atomic::write_atomic(&path, "[]\n")?;
            Ok(path)
        }
        Err(error) => Err(error.into()),
    }
}

fn write_jobs(data_dir: &Path, records: &[RoutineJob]) -> Result<(), RoutineError> {
    let path = routine_jobs_file(data_dir);
    let serialized = format!("{}\n", serde_json::to_string_pretty(records)?);
    crate::atomic::write_atomic(&path, &serialized)?;
    Ok(())
}

pub fn save_routine_jobs(data_dir: &Path, records: &[RoutineJob]) -> Result<(), RoutineError> {
    let _guard = lock_store();
    write_jobs(data_dir, records)
}

pub fn load_routine_jobs(data_dir: &Path) -> Result<Vec<RoutineJob>, RoutineError> {
    let path = ensure_jobs_file(data_dir)?;
    let raw = fs::read_to_string(path)?;
    parse_jobs_json(&raw, false, &now_iso())
}

/// Seeds factory defaults once: an existing store is never re-seeded, even when empty.
pub fn seed_default_routine_jobs(data_dir: &Path) -> Result<bool, RoutineError> {
    let _guard = lock_store();
    let path = routine_jobs_file(data_dir);
    match fs::read_to_string(&path) {
        Ok(_) => return Ok(false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let now = now_iso();
    write_jobs(data_dir, &default_routine_records(&now))?;
    Ok(true)
}

/// Runs on every boot: reactivates mandatory system routines and backfills missing defaults
/// without touching user pauses or existing records.
pub fn ensure_internal_routine_jobs(data_dir: &Path) -> Result<Vec<String>, RoutineError> {
    let _guard = lock_store();
    let path = routine_jobs_file(data_dir);
    let existed = path.exists();
    ensure_jobs_file(data_dir)?;
    let raw = fs::read_to_string(&path)?;
    let now = now_iso();
    let mut records = parse_jobs_json(&raw, true, &now)?;
    let mut changed = false;
    for job in &mut records {
        if job.is_system() && job.paused {
            job.paused = false;
            changed = true;
        }
    }
    let mut known: BTreeSet<String> = records.iter().map(|job| job.name.clone()).collect();
    let mut added = Vec::new();
    for def in default_routine_records(&now) {
        if !def.is_system() || def.name.is_empty() || !known.insert(def.name.clone()) {
            continue;
        }
        added.push(def.name.clone());
        records.push(def);
    }
    if changed || !added.is_empty() {
        if existed {
            fs::copy(&path, backup_path(&path))?;
        }
        write_jobs(data_dir, &records)?;
    }
    Ok(added)
}

pub fn create_routine_job(
    data_dir: &Path,
    mut def: RoutineJobDef,
) -> Result<RoutineJob, RoutineError> {
    let _guard = lock_store();
    def.name = def.name.trim().to_owned();
    if def.name.is_empty() {
        return Err(invalid("missing job name"));
    }
    let mut records = load_routine_jobs(data_dir)?;
    if records.iter().any(|job| job.name == def.name) {
        return Err(invalid(format!("job already exists: {}", def.name)));
    }
    def.paused = false;
    let now = now_iso();
    def.created_at = Some(now.clone());
    def.updated_at = Some(now);
    let record = define_routine_job(def)?;
    records.push(record.clone());
    write_jobs(data_dir, &records)?;
    Ok(record)
}

fn apply_patch(mut next: RoutineJob, patch: RoutineJobPatch) -> Result<RoutineJob, RoutineError> {
    let message_patch = patch.message;
    let view_patch = patch.view;
    let message_provided = message_patch.is_some();
    let view_provided = view_patch.is_some();
    let schedule_provided = patch.schedule.is_some();
    if let Some(title) = patch.title {
        let title = title.trim();
        if !title.is_empty() {
            next.title = Some(title.to_owned());
        }
    }
    if let Some(prompt) = patch.prompt {
        next.prompt = prompt.trim().to_owned();
    }
    if let Some(message) = message_patch {
        next.message = message;
        if !view_provided {
            next.view = None;
        }
    }
    if let Some(view) = view_patch {
        next.view = view;
        if !message_provided {
            next.message = None;
        }
    }
    if let Some(session_id) = patch.session_id {
        let session_id = session_id.trim();
        next.session_id = (!session_id.is_empty()).then(|| session_id.to_owned());
    }
    if let Some(profile) = patch.profile {
        next.profile = profile
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
    }
    if let Some(context) = patch.context {
        next.context = context
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
    }
    if let Some(schedule) = patch.schedule {
        next.schedule = schedule;
    }
    if let Some(skills) = patch.skills {
        next.skills = Some(skills);
    }
    if let Some(script) = patch.script {
        next.script = script
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
    }
    if let Some(no_agent) = patch.no_agent {
        next.no_agent = no_agent.then_some(true);
    }
    if let Some(paused) = patch.paused {
        next.paused = paused;
    }
    if let Some(notifications) = patch.notifications {
        next.notifications = notifications;
    }
    if let Some(state_max_entries) = patch.state_max_entries {
        next.state_max_entries = state_max_entries
            .filter(|value| *value > 0)
            .map(|value| value.min(super::state::ABSOLUTE_MAX_ENTRIES));
    }
    if next.notifications.is_some() {
        if schedule_provided && !matches!(next.schedule, Schedule::Events) {
            return Err(invalid(
                "A notification routine runs on events, not on a schedule.",
            ));
        }
        next.schedule = Schedule::Events;
    } else if matches!(next.schedule, Schedule::Events) {
        return Err(invalid("Give the routine a schedule or notifications."));
    }
    define_routine_job(job_def_from_job(&next))
}

pub fn update_routine_job(
    data_dir: &Path,
    name: &str,
    patch: RoutineJobPatch,
) -> Result<RoutineJob, RoutineError> {
    let _guard = lock_store();
    let mut records = load_routine_jobs(data_dir)?;
    let Some(index) = records.iter().position(|job| job.name == name) else {
        return Err(invalid(format!("job not found: {name}")));
    };
    let current = records[index].clone();
    if current.is_system() {
        return Err(invalid(system_routine_message(name, "edited")));
    }
    let next = apply_patch(current.clone(), patch)?;
    let mut updated = define_routine_job(job_def_from_job(&next))?;
    updated.created_at = current.created_at;
    updated.updated_at = now_iso();
    records[index] = updated.clone();
    write_jobs(data_dir, &records)?;
    Ok(updated)
}

fn set_paused(
    data_dir: &Path,
    name: &str,
    paused: bool,
    verb: &str,
) -> Result<RoutineJob, RoutineError> {
    let _guard = lock_store();
    let mut records = load_routine_jobs(data_dir)?;
    let Some(index) = records.iter().position(|job| job.name == name) else {
        return Err(invalid(format!("job not found: {name}")));
    };
    if records[index].is_system() {
        return Err(invalid(system_routine_message(name, verb)));
    }
    records[index].paused = paused;
    records[index].updated_at = now_iso();
    let record = records[index].clone();
    write_jobs(data_dir, &records)?;
    Ok(record)
}

pub fn pause_routine_job(data_dir: &Path, name: &str) -> Result<RoutineJob, RoutineError> {
    set_paused(data_dir, name, true, "paused")
}

pub fn resume_routine_job(data_dir: &Path, name: &str) -> Result<RoutineJob, RoutineError> {
    set_paused(data_dir, name, false, "resumed")
}

pub fn remove_routine_job(data_dir: &Path, name: &str) -> Result<bool, RoutineError> {
    let _guard = lock_store();
    let mut records = load_routine_jobs(data_dir)?;
    let Some(index) = records.iter().position(|job| job.name == name) else {
        return Ok(false);
    };
    if records[index].is_system() {
        return Err(invalid(system_routine_message(name, "deleted")));
    }
    records.remove(index);
    write_jobs(data_dir, &records)?;
    delete_state(data_dir, name)?;
    Ok(true)
}

/// Removes a routine only when its stored definition still matches `version`.
pub fn delete_routine_job(
    data_dir: &Path,
    name: &str,
    version: &str,
) -> Result<bool, RoutineError> {
    let _guard = lock_store();
    let records = load_routine_jobs(data_dir)?;
    let total = records.len();
    let next: Vec<RoutineJob> = records
        .into_iter()
        .filter(|job| !(job.name == name && routine_job_version(job) == version))
        .collect();
    if next.len() == total {
        return Ok(false);
    }
    write_jobs(data_dir, &next)?;
    Ok(true)
}

pub fn next_run_for(
    data_dir: &Path,
    name: &str,
    from: DateTime<Local>,
) -> Result<Option<DateTime<Local>>, RoutineError> {
    let records = load_routine_jobs(data_dir)?;
    let job = records
        .into_iter()
        .find(|job| job.name == name)
        .ok_or_else(|| invalid(format!("job not found: {name}")))?;
    if job.paused {
        return Ok(None);
    }
    schedule::next_run_at(&job.schedule, from)
}

pub fn routine_job_version(record: &RoutineJob) -> String {
    serde_json::to_string(record).unwrap_or_else(|_| "null".to_owned())
}

/// Loads, mutates and rewrites the store under the store lock, keeping a `.bak` copy and
/// restoring the previous file if the write fails.
pub(crate) fn update_routine_jobs_with_backup<T>(
    data_dir: &Path,
    mutate: impl FnOnce(&mut Vec<RoutineJob>) -> Result<T, RoutineError>,
) -> Result<T, RoutineError> {
    let _guard = lock_store();
    let path = ensure_jobs_file(data_dir)?;
    let original = fs::read_to_string(&path)?;
    let mut records = parse_jobs_json(&original, false, &now_iso())?;
    let result = mutate(&mut records)?;
    fs::copy(&path, backup_path(&path))?;
    if let Err(error) = write_jobs(data_dir, &records) {
        let _ = crate::atomic::write_atomic(&path, &original);
        return Err(error);
    }
    Ok(result)
}
