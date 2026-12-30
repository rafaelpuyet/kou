//! One breakdown of a routine script reaches its chat once and wakes the agent once.
use std::collections::BTreeSet;
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use rusqlite::{OptionalExtension, params};

use super::RoutineError;
use super::model::RoutineJob;
use super::store::routine_job_version;

pub type WakeAgent = Arc<
    dyn Fn(String, String, Arc<dyn Fn() + Send + Sync>) -> BoxFuture<'static, Result<bool, String>>
        + Send
        + Sync,
>;

static WAKING: Mutex<Option<BTreeSet<String>>> = Mutex::new(None);

fn waking_set() -> std::sync::MutexGuard<'static, Option<BTreeSet<String>>> {
    WAKING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn wake_text(name: &str) -> String {
    format!(
        "[routine:{name} @ {}] This routine's script broke, and this turn opened so that you look into it. The error is in its \"Failed\" entry in this chat.

Find the cause, starting from the routine and what its script reads. If you can fix it without a decision from the person, fix it, check that it works and tell them only what matters to them. If it needs their decision, judge by the case and by what they already told you, and make that decision easy. If it cannot be closed now, leave it as a task with what you tried. Before repeating anything the script does outside, check what it already did.

Nothing retries this run. The same failure will not open another turn until the script works again or the routine changes.",
        chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    )
}

fn failure_row(data_dir: &Path, name: &str, version: &str) -> Result<Option<i64>, RoutineError> {
    super::executions::run_db(data_dir, |db| {
        let row = db
            .query_row(
                "SELECT woken FROM routine_script_failures WHERE job = ?1 AND version = ?2",
                params![name, version],
                |row| row.get::<_, i64>(0),
            )
            .optional()?;
        Ok(row)
    })
}

fn mark_woken(data_dir: &Path, name: &str, version: &str, woken: i64) {
    let _ = super::executions::run_db(data_dir, |db| {
        db.execute(
            "UPDATE routine_script_failures SET woken = ?1 WHERE job = ?2 AND version = ?3",
            params![woken, name, version],
        )?;
        Ok(())
    });
}

/// Records a breakdown and wakes the routine's chat when a wake handler is available.
pub async fn report_script_failure<F>(
    data_dir: &Path,
    job: &RoutineJob,
    session_id: &str,
    record: F,
    wake: Option<&WakeAgent>,
) -> Result<bool, RoutineError>
where
    F: Future<Output = bool>,
{
    let name = job.name.as_str();
    let version = routine_job_version(job);
    let open = failure_row(data_dir, name, &version)?;
    if open.is_none() {
        if !record.await {
            crate::log_warn!("[routine] {name} could not record its script failure in the chat");
        }
        super::executions::run_db(data_dir, |db| {
            db.execute(
                "INSERT OR REPLACE INTO routine_script_failures(job, version, woken) VALUES (?1, ?2, 0)",
                params![name, version],
            )?;
            Ok(())
        })?;
    }
    let key = format!("{}\0{name}", data_dir.to_string_lossy());
    let already_waking = {
        let guard = waking_set();
        guard.as_ref().is_some_and(|set| set.contains(&key))
    };
    let Some(wake) = wake else {
        return Ok(open.is_none());
    };
    if open == Some(1) || already_waking {
        return Ok(open.is_none());
    }
    {
        let mut guard = waking_set();
        guard.get_or_insert_with(BTreeSet::new).insert(key.clone());
    }
    let data_dir = data_dir.to_path_buf();
    let name_owned = name.to_owned();
    let version_owned = version.clone();
    let session_id = session_id.to_owned();
    let wake = wake.clone();
    let mark_data_dir = data_dir.clone();
    let mark_name = name_owned.clone();
    let mark_version = version_owned.clone();
    let started: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        mark_woken(&mark_data_dir, &mark_name, &mark_version, 1);
    });
    let text = wake_text(name);
    let future = wake(session_id, text, started);
    let spawn_key = key.clone();
    let spawn = tokio::runtime::Handle::try_current().ok().map(|handle| {
        handle.spawn(async move {
            match future.await {
                Ok(ran) => {
                    if !ran {
                        mark_woken(&data_dir, &name_owned, &version_owned, 0);
                    }
                }
                Err(error) => {
                    crate::log_warn!("[routine] {name_owned} could not wake its chat: {error}");
                }
            }
            let mut guard = waking_set();
            if let Some(set) = guard.as_mut() {
                set.remove(&spawn_key);
            }
        })
    });
    if spawn.is_none() {
        let mut guard = waking_set();
        if let Some(set) = guard.as_mut() {
            set.remove(&key);
        }
    }
    Ok(open.is_none())
}

pub fn close_script_failure(data_dir: &Path, name: &str) -> Result<(), RoutineError> {
    super::executions::run_db(data_dir, |db| {
        db.execute("DELETE FROM routine_script_failures WHERE job = ?1", [name])?;
        Ok(())
    })
}

pub fn prune_script_failures(data_dir: &Path, names: &[String]) -> Result<(), RoutineError> {
    super::executions::run_db(data_dir, |db| {
        let keep = serde_json::to_string(names)?;
        db.execute(
            "DELETE FROM routine_script_failures WHERE job NOT IN (SELECT value FROM json_each(?1))",
            [keep],
        )?;
        Ok(())
    })
}
