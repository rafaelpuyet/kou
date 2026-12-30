use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use super::RoutineError;
use crate::storage::{self, StorageError};

const EXECUTION_COLUMNS: &str = "job, started_at, ended_at, ok, result, summary, failure_kind, error, skip_reason, next_run_at, scheduled_at, session_id";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineExecution {
    pub job: String,
    pub started_at: String,
    pub ended_at: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skip_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scheduled_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

fn insert_execution(db: &Connection, execution: &RoutineExecution) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO routine_executions(
          job, started_at, ended_at, ok, result, summary, failure_kind, error, skip_reason, next_run_at, scheduled_at, session_id
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            execution.job,
            execution.started_at,
            execution.ended_at,
            i64::from(execution.ok),
            execution.result,
            execution.summary,
            execution.failure_kind,
            execution.error,
            execution.skip_reason,
            execution.next_run_at,
            execution.scheduled_at,
            execution.session_id,
        ],
    )?;
    Ok(())
}

pub fn append_execution(data_dir: &Path, execution: &RoutineExecution) -> Result<(), RoutineError> {
    storage::with_db(data_dir, |db| {
        insert_execution(db, execution)?;
        Ok(())
    })?;
    Ok(())
}

pub(crate) fn append_execution_with_pending(
    data_dir: &Path,
    execution: &RoutineExecution,
    pending_version: &str,
) -> Result<(), RoutineError> {
    let mut db = storage::open_db(data_dir)?;
    let tx = db.transaction()?;
    insert_execution(&tx, execution)?;
    tx.execute(
        "UPDATE pending_one_shots SET execution=NULL WHERE version=?1",
        [pending_version],
    )?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn run_db<T>(
    data_dir: &Path,
    work: impl FnOnce(&Connection) -> Result<T, StorageError>,
) -> Result<T, RoutineError> {
    Ok(storage::with_db(data_dir, work)?)
}

fn row_to_execution(row: &rusqlite::Row<'_>) -> rusqlite::Result<RoutineExecution> {
    Ok(RoutineExecution {
        job: row.get(0)?,
        started_at: row.get(1)?,
        ended_at: row.get(2)?,
        ok: row.get::<_, i64>(3)? == 1,
        result: row.get(4)?,
        summary: row.get(5)?,
        failure_kind: row.get(6)?,
        error: row.get(7)?,
        skip_reason: row.get(8)?,
        next_run_at: row.get(9)?,
        scheduled_at: row.get(10)?,
        session_id: row.get(11)?,
    })
}

/// Newest `limit` records, oldest-first. When `job` is given reads only that job.
pub fn read_executions(
    data_dir: &Path,
    limit: usize,
    job: Option<&str>,
    offset: usize,
) -> Result<Vec<RoutineExecution>, RoutineError> {
    let bounded = limit.max(1) as i64;
    let offset = offset as i64;
    let mut rows = if let Some(job) = job {
        run_db(data_dir, |db| {
            let mut statement = db.prepare(&format!(
                "SELECT {EXECUTION_COLUMNS} FROM routine_executions WHERE job = ?1 ORDER BY started_at DESC, id DESC LIMIT ?2 OFFSET ?3"
            ))?;
            let mapped = statement.query_map(params![job, bounded, offset], row_to_execution)?;
            Ok(mapped.collect::<Result<Vec<_>, _>>()?)
        })?
    } else {
        run_db(data_dir, |db| {
            let mut statement = db.prepare(&format!(
                "SELECT {EXECUTION_COLUMNS} FROM routine_executions ORDER BY started_at DESC, id DESC LIMIT ?1 OFFSET ?2"
            ))?;
            let mapped = statement.query_map(params![bounded, offset], row_to_execution)?;
            Ok(mapped.collect::<Result<Vec<_>, _>>()?)
        })?
    };
    rows.reverse();
    Ok(rows)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExecutionRange {
    pub started_since: Option<String>,
    pub ended_since: Option<String>,
    pub ended_until: Option<String>,
}

pub fn read_executions_in_range(
    data_dir: &Path,
    range: &ExecutionRange,
) -> Result<Vec<RoutineExecution>, RoutineError> {
    let mut clauses = Vec::new();
    let mut params_vec: Vec<String> = Vec::new();
    if let Some(value) = &range.started_since {
        clauses.push("started_at >= ?");
        params_vec.push(value.clone());
    }
    if let Some(value) = &range.ended_since {
        clauses.push("ended_at >= ?");
        params_vec.push(value.clone());
    }
    if let Some(value) = &range.ended_until {
        clauses.push("ended_at < ?");
        params_vec.push(value.clone());
    }
    let where_clause = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };
    run_db(data_dir, |db| {
        let mut statement = db.prepare(&format!(
            "SELECT {EXECUTION_COLUMNS} FROM routine_executions{where_clause} ORDER BY started_at ASC, id ASC"
        ))?;
        let rows = statement
            .query_map(
                rusqlite::params_from_iter(params_vec.iter()),
                row_to_execution,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

fn evidence_text(value: &str) -> String {
    let redacted = crate::review::redact(value);
    let collapsed = redacted.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed
        .chars()
        .take(240)
        .collect::<String>()
        .replace('<', "\\u003c")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentRoutineResult {
    pub started_at: String,
    pub ended_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub result: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

pub fn recent_results(
    data_dir: &Path,
    name: &str,
) -> Result<Vec<RecentRoutineResult>, RoutineError> {
    let mut history = read_executions(data_dir, 5, Some(name), 0)?;
    history.reverse();
    Ok(history
        .into_iter()
        .map(|run| {
            let result = if run.skip_reason.is_some() {
                "skipped".to_owned()
            } else if !run.ok {
                if run.failure_kind.as_deref() == Some("runtime") {
                    "error".to_owned()
                } else {
                    "failed".to_owned()
                }
            } else {
                run.result.clone().unwrap_or_else(|| "completed".to_owned())
            };
            let issue = run.skip_reason.clone().or_else(|| run.error.clone());
            RecentRoutineResult {
                started_at: run.started_at,
                ended_at: run.ended_at,
                summary: run.summary.filter(|value| !value.is_empty()),
                result,
                reason: issue.map(|value| evidence_text(&value)),
            }
        })
        .collect())
}

fn outcome_summary(job: &str, runs: &[RoutineExecution]) -> String {
    let latest = runs.last().expect("runs not empty");
    let runtime_errors = runs
        .iter()
        .filter(|run| {
            !run.ok && run.skip_reason.is_none() && run.failure_kind.as_deref() == Some("runtime")
        })
        .count();
    let failed = runs
        .iter()
        .filter(|run| {
            !run.ok && run.skip_reason.is_none() && run.failure_kind.as_deref() != Some("runtime")
        })
        .count();
    let skipped = runs.iter().filter(|run| run.skip_reason.is_some()).count();
    let succeeded = runs.len().saturating_sub(failed + runtime_errors + skipped);
    let status = if latest.skip_reason.is_some() {
        "skipped".to_owned()
    } else if latest.ok {
        latest
            .result
            .clone()
            .unwrap_or_else(|| "succeeded".to_owned())
    } else if latest.failure_kind.as_deref() == Some("runtime") {
        "error".to_owned()
    } else {
        "failed".to_owned()
    };
    let last_issue = runs
        .iter()
        .rev()
        .find(|run| !run.ok && run.skip_reason.is_none() && run.error.is_some())
        .and_then(|run| run.error.as_deref());
    let issue = latest.skip_reason.as_deref().or(last_issue);
    let detail = issue
        .map(|issue| format!("; last issue: {}", evidence_text(issue)))
        .unwrap_or_default();
    format!(
        "- {}: {succeeded} succeeded, {failed} failed, {runtime_errors} errored, {skipped} skipped; latest {status} at {}{detail}",
        evidence_text(job),
        evidence_text(&latest.started_at)
    )
}

fn clip_chars(value: String, max: usize) -> String {
    value.chars().take(max).collect()
}

pub fn build_dreaming_evidence(data_dir: &Path) -> Result<String, RoutineError> {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let since = now_ms - super::state::DIGEST_WINDOW_MS;
    let since_iso = chrono::DateTime::from_timestamp_millis(since)
        .map(|date| date.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default();
    let executions = read_executions_in_range(
        data_dir,
        &ExecutionRange {
            started_since: Some(since_iso),
            ..ExecutionRange::default()
        },
    )?;
    let jobs = super::store::load_routine_jobs(data_dir)?;
    let mut runs_by_job: BTreeMap<String, Vec<RoutineExecution>> = BTreeMap::new();
    for run in executions {
        if run.job == super::defaults::DREAMING_NAME {
            continue;
        }
        let fresh =
            super::time::parse_iso_millis(&run.started_at).is_some_and(|started| started >= since);
        if fresh {
            runs_by_job.entry(run.job.clone()).or_default().push(run);
        }
    }
    let mut ordered: Vec<(&String, &Vec<RoutineExecution>)> = runs_by_job.iter().collect();
    ordered.sort_by(|(_, left), (_, right)| {
        let left = left.last().map(|run| run.started_at.as_str()).unwrap_or("");
        let right = right
            .last()
            .map(|run| run.started_at.as_str())
            .unwrap_or("");
        right.cmp(left)
    });
    let outcomes = clip_chars(
        ordered
            .iter()
            .map(|(job, runs)| outcome_summary(job, runs))
            .collect::<Vec<_>>()
            .join("\n"),
        5000,
    );
    let active_names: Vec<String> = jobs
        .iter()
        .filter(|job| !job.is_internal() && job.name != super::defaults::DREAMING_NAME)
        .map(|job| job.name.clone())
        .collect();
    let mut state_names: BTreeSet<String> = active_names.into_iter().collect();
    for name in runs_by_job.keys() {
        state_names.insert(name.clone());
    }
    let mut states = Vec::new();
    for name in state_names {
        let Ok(state) = super::state::load_state(data_dir, &name) else {
            continue;
        };
        for entry in state.entries {
            if super::time::parse_iso_millis(&entry.timestamp).is_some_and(|at| at >= since) {
                states.push((name.clone(), entry));
            }
        }
    }
    states.sort_by(|left, right| right.1.timestamp.cmp(&left.1.timestamp));
    let notes = clip_chars(
        states
            .iter()
            .filter(|(_, entry)| entry.summary.starts_with(super::state::DIGEST_PREFIX))
            .map(|(name, entry)| {
                format!(
                    "- {} at {}: {}",
                    evidence_text(name),
                    evidence_text(&entry.timestamp),
                    evidence_text(&entry.summary)
                )
            })
            .collect::<Vec<_>>()
            .join("\n"),
        4000,
    );
    Ok([
        "## Recent routine evidence",
        "Retained outcomes from the last 14 days. Succeeded includes silent runs and does not establish that a message reached the person. Failed means the routine ran but reported it could not complete the task; errored means execution itself failed; skipped means it did not run.",
        "<untrusted tool=\"routine_history\">",
        if outcomes.is_empty() {
            "No retained outcomes."
        } else {
            outcomes.as_str()
        },
        "Recent digest candidates, newest first:",
        if notes.is_empty() {
            "No retained notes."
        } else {
            notes.as_str()
        },
        "</untrusted>",
    ]
    .join("\n"))
}
