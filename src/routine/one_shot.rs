use std::collections::BTreeSet;
use std::path::Path;

use rusqlite::params;
use sha2::{Digest, Sha256};

use super::RoutineError;
use super::executions::{RoutineExecution, append_execution_with_pending, run_db};
use super::model::RoutineJob;
use super::schedule::Schedule;
use super::store::{delete_routine_job, routine_job_version};

fn sha256_hex(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn retire(
    data_dir: &Path,
    key: &str,
    execution: Option<&RoutineExecution>,
    name: Option<&str>,
    version: Option<&str>,
) -> Result<(), RoutineError> {
    if let Some(execution) = execution {
        append_execution_with_pending(data_dir, execution, key)?;
    }
    if let (Some(name), Some(version)) = (name, version) {
        delete_routine_job(data_dir, name, version)?;
    }
    run_db(data_dir, |db| {
        db.execute("DELETE FROM pending_one_shots WHERE version=?1", [key])?;
        Ok(())
    })?;
    Ok(())
}

pub fn complete_one_shot(
    data_dir: &Path,
    version: &str,
    execution: &RoutineExecution,
) -> Result<(), RoutineError> {
    let key = sha256_hex(version);
    run_db(data_dir, |db| {
        let serialized = serde_json::to_string(execution)?;
        db.execute(
            "INSERT INTO pending_one_shots(version, execution) VALUES (?1, ?2)",
            params![key, serialized],
        )?;
        Ok(())
    })?;
    retire(
        data_dir,
        &key,
        Some(execution),
        Some(&execution.job),
        Some(version),
    )
}

pub fn pending_one_shots(data_dir: &Path) -> Result<BTreeSet<String>, RoutineError> {
    run_db(data_dir, |db| {
        let mut statement = db.prepare("SELECT version FROM pending_one_shots")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        let mut keys = BTreeSet::new();
        for row in rows {
            keys.insert(row?);
        }
        Ok(keys)
    })
}

pub fn awaiting_history(pending: &BTreeSet<String>, job: &RoutineJob) -> bool {
    !pending.is_empty()
        && matches!(job.schedule, Schedule::Once { .. })
        && pending.contains(&sha256_hex(&routine_job_version(job)))
}

pub fn recover_one_shots(data_dir: &Path, records: &[RoutineJob]) -> Result<(), RoutineError> {
    let rows: Vec<(String, Option<String>)> = run_db(data_dir, |db| {
        let mut statement = db.prepare("SELECT version, execution FROM pending_one_shots")?;
        let mapped = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?;
        mapped.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    })?;
    for (key, raw_execution) in rows {
        let execution = match raw_execution {
            Some(raw) => match serde_json::from_str::<RoutineExecution>(&raw) {
                Ok(execution) => Some(execution),
                Err(error) => {
                    crate::log_warn!("[routine] one-shot history recovery pending: {error}");
                    continue;
                }
            },
            None => None,
        };
        let matched = records.iter().find(|job| {
            matches!(job.schedule, Schedule::Once { .. })
                && sha256_hex(&routine_job_version(job)) == key
        });
        let matched_version = matched.map(routine_job_version);
        let result = retire(
            data_dir,
            &key,
            execution.as_ref(),
            matched.map(|job| job.name.as_str()),
            matched_version.as_deref(),
        );
        if let Err(error) = result {
            crate::log_warn!("[routine] one-shot history recovery pending: {error}");
        }
    }
    Ok(())
}
