//! Native internal routines (journal-close) and the journal publication gate.
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Local};
use futures_util::future::BoxFuture;
use rusqlite::OptionalExtension;

use super::defaults::JOURNAL_CLOSE_NAME;
use super::executions::{ExecutionRange, read_executions_in_range};
use super::scheduler::JobOutcome;
use super::sessions::RoutineReport;
use super::time::{iso_from, parse_instant};
use crate::memory::{
    ActivityReportOptions, MemoryOptions, PublishJournalDayOptions, append_activity_report,
    journal_path_for, journal_window_end, latest_journal_cutoff, local_date, publish_journal_day,
};

pub type NativeJobFn =
    Arc<dyn Fn(Option<DateTime<Local>>) -> BoxFuture<'static, JobOutcome> + Send + Sync>;
pub type NativeRoutines = BTreeMap<String, NativeJobFn>;
pub type JournalReadyFn = Arc<dyn Fn(DateTime<Local>, DateTime<Local>) -> bool + Send + Sync>;

fn local_midnight(now: DateTime<Local>) -> i64 {
    let naive = now
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .expect("valid midnight");
    super::time::resolve_local(naive).timestamp_millis()
}

fn parse_day_millis(date: &str) -> Option<i64> {
    let parsed = crate::memory::parse_journal_date(date)?;
    let naive = parsed.and_hms_opt(0, 0, 0)?;
    Some(super::time::resolve_local(naive).timestamp_millis())
}

/// Seeds the journal cursor and the first server day exactly like boot does; idempotent.
pub fn ensure_journal_progress(
    data_dir: &Path,
    created_at: Option<DateTime<Local>>,
    now: DateTime<Local>,
) -> Result<(), super::RoutineError> {
    let first = latest_journal_cutoff(created_at.unwrap_or(now)).timestamp_millis();
    let today = local_midnight(now);
    super::executions::run_db(data_dir, |db| {
        db.execute(
            "INSERT OR IGNORE INTO journal_progress(id, next_day) VALUES (1, ?1)",
            [first],
        )?;
        db.execute(
            "INSERT OR IGNORE INTO server_days(day) VALUES (?1)",
            [today],
        )?;
        Ok(())
    })
}

/// The journal cursor gate: records today's server day and reports whether the next
/// unpublished journal window is due for the given scheduled occurrence.
pub fn journal_schedule(data_dir: impl Into<PathBuf>) -> JournalReadyFn {
    let data_dir = data_dir.into();
    let last_seen_day = Arc::new(Mutex::new(None::<i64>));
    Arc::new(move |scheduled, now| {
        let today = local_midnight(now);
        let progress = super::executions::run_db(&data_dir, |db| {
            let mut guard = last_seen_day
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if *guard != Some(today) {
                db.execute(
                    "INSERT OR IGNORE INTO server_days(day) VALUES (?1)",
                    [today],
                )?;
                *guard = Some(today);
            }
            let next_day: Option<i64> = db
                .query_row(
                    "SELECT next_day FROM journal_progress WHERE id = 1",
                    [],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(next_day)
        });
        let Ok(Some(next_day)) = progress else {
            return false;
        };
        let Some(cursor) = DateTime::<chrono::Utc>::from_timestamp_millis(next_day)
            .map(|value| value.with_timezone(&Local))
        else {
            return false;
        };
        journal_window_end(&local_date(cursor))
            .is_some_and(|end| end.timestamp_millis() <= scheduled.timestamp_millis())
    })
}

fn journal_is_offline(data_dir: &Path, date: &str) -> Result<bool, String> {
    let day = parse_day_millis(date).ok_or_else(|| format!("invalid journal date: {date}"))?;
    super::executions::run_db(data_dir, |db| {
        let found: Option<i64> = db
            .query_row(
                "SELECT 1 WHERE EXISTS (SELECT 1 FROM server_days WHERE day < ?1)
                   AND NOT EXISTS (SELECT 1 FROM server_days WHERE day = ?1)",
                [day],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    })
    .map_err(|error| error.to_string())
}

fn backfill_outcomes(
    data_dir: &Path,
    memory_opts: Option<&MemoryOptions>,
    start: DateTime<Local>,
    end: DateTime<Local>,
) -> Result<(), String> {
    let db = crate::storage::open_db(data_dir).map_err(|error| error.to_string())?;
    let store = crate::session::SessionStore::open(db);
    let known: HashSet<String> = store
        .list_sessions()
        .map_err(|error| error.to_string())?
        .into_iter()
        .map(|session| session.id)
        .collect();
    let fallback = store
        .default_session_id()
        .map_err(|error| error.to_string())?;
    let range = ExecutionRange {
        ended_since: Some(iso_from(start)),
        ended_until: Some(iso_from(end)),
        ..ExecutionRange::default()
    };
    let runs = read_executions_in_range(data_dir, &range).map_err(|error| error.to_string())?;
    for run in runs {
        let Some(ended_ms) = super::time::parse_iso_millis(&run.ended_at) else {
            continue;
        };
        let Some(ended) = DateTime::<chrono::Utc>::from_timestamp_millis(ended_ms)
            .map(|value| value.with_timezone(&Local))
        else {
            continue;
        };
        if ended_ms < start.timestamp_millis() || ended_ms >= end.timestamp_millis() {
            continue;
        }
        if run.job == JOURNAL_CLOSE_NAME || run.ok {
            continue;
        }
        let status = if run.skip_reason.is_some() {
            "skipped"
        } else if run.failure_kind.as_deref() == Some("runtime") {
            "error"
        } else {
            "failed"
        };
        let issue = run
            .error
            .as_deref()
            .or(run.skip_reason.as_deref())
            .unwrap_or("");
        let detail: String = issue.chars().take(240).collect();
        let session_id = run
            .session_id
            .as_ref()
            .filter(|id| known.contains(*id))
            .cloned()
            .unwrap_or_else(|| fallback.clone());
        let body = if detail.is_empty() {
            format!("[routine:{}] {status}", run.job)
        } else {
            format!("[routine:{}] {status}: {detail}", run.job)
        };
        let key = format!("execution:{}:{}:{session_id}", run.job, run.ended_at);
        append_activity_report(
            data_dir,
            &local_date(ended),
            &body,
            memory_opts,
            Some(&key),
            Some(ActivityReportOptions {
                at: Some(ended),
                session_id: Some(session_id),
                routine: Some(run.job.clone()),
                source: Some("routine".to_owned()),
            }),
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Closes every journal window whose 03:50 cutoff has passed, backfilling failed
/// routine outcomes and publishing each day before advancing the persisted cursor.
pub async fn run_journal_close(
    data_dir: &Path,
    memory_opts: Option<&MemoryOptions>,
    scheduled_at: DateTime<Local>,
) -> Result<(), String> {
    let cutoff = latest_journal_cutoff(scheduled_at);
    loop {
        let next_day: Option<i64> = super::executions::run_db(data_dir, |db| {
            let row = db
                .query_row(
                    "SELECT next_day FROM journal_progress WHERE id = 1",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?;
            Ok(row)
        })
        .map_err(|error| error.to_string())?;
        let Some(next_day) = next_day else {
            return Ok(());
        };
        let Some(start) = DateTime::<chrono::Utc>::from_timestamp_millis(next_day)
            .map(|value| value.with_timezone(&Local))
        else {
            return Ok(());
        };
        let date = local_date(start);
        let Some(end) = journal_window_end(&date) else {
            return Ok(());
        };
        if end > cutoff {
            return Ok(());
        }
        let path = journal_path_for(data_dir, &date, memory_opts);
        let existing = std::fs::read_to_string(&path).unwrap_or_default();
        if existing.trim().is_empty() {
            backfill_outcomes(data_dir, memory_opts, start, end)?;
            let offline = journal_is_offline(data_dir, &date)?;
            publish_journal_day(&PublishJournalDayOptions {
                data_dir: data_dir.to_path_buf(),
                date: date.clone(),
                start,
                end,
                memory_opts: memory_opts.cloned(),
                offline,
            })
            .map_err(|error| error.to_string())?;
        }
        let end_ms = end.timestamp_millis();
        super::executions::run_db(data_dir, |db| {
            db.execute(
                "UPDATE journal_progress SET next_day = ?1 WHERE id = 1",
                [end_ms],
            )?;
            db.execute(
                "DELETE FROM server_days
                 WHERE day < (SELECT max(day) FROM server_days WHERE day < ?1)",
                [end_ms],
            )?;
            Ok(())
        })
        .map_err(|error| error.to_string())?;
    }
}

pub fn create_native_routines(
    data_dir: impl Into<PathBuf>,
    memory_opts: Option<MemoryOptions>,
) -> NativeRoutines {
    let data_dir = data_dir.into();
    let journal_dir = data_dir.clone();
    let journal_opts = memory_opts;
    let journal: NativeJobFn = Arc::new(move |scheduled_at| {
        let data_dir = journal_dir.clone();
        let memory_opts = journal_opts.clone();
        Box::pin(async move {
            let when = scheduled_at.unwrap_or_else(Local::now);
            match run_journal_close(&data_dir, memory_opts.as_ref(), when).await {
                Ok(()) => JobOutcome::Success {
                    result: None,
                    summary: None,
                },
                Err(error) => JobOutcome::runtime_error(error),
            }
        })
    });
    let mut routines = NativeRoutines::new();
    routines.insert(JOURNAL_CLOSE_NAME.to_owned(), journal);
    routines
}

/// Runs a native handler for an internal routine; the scheduler never starts a model for it.
pub async fn execute_internal_routine(
    handler: &NativeJobFn,
    scheduled_at: Option<DateTime<Local>>,
) -> JobOutcome {
    handler(scheduled_at).await
}

/// Outcome recorded in the night's log when Dreaming finishes, matching the model report.
pub fn dreaming_close_outcome(report: Option<&RoutineReport>, text: &str) -> String {
    let status = report.and_then(|report| report.status.as_deref());
    if status == Some("failed") {
        return match report.and_then(|report| report.summary.as_deref()) {
            Some(summary) if !summary.is_empty() => format!("model failure: {summary}"),
            _ => "model failure".to_owned(),
        };
    }
    if status.is_none() {
        return "missing routine log".to_owned();
    }
    if text.trim().is_empty() {
        return "missing final response".to_owned();
    }
    "ok".to_owned()
}

/// Closes the night folder with the outcome derived from the Dreaming model run.
pub fn finish_dreaming_run(
    data_dir: &Path,
    memory_opts: Option<&MemoryOptions>,
    date: &str,
    report: Option<&RoutineReport>,
    text: &str,
    now: DateTime<Local>,
) -> String {
    let outcome = dreaming_close_outcome(report, text);
    crate::memory::close_dreaming_run(data_dir, date, &outcome, now, memory_opts);
    outcome
}

/// Parses a stored ISO timestamp as a local instant, for boot seeding from a routine record.
pub fn parse_created_at(value: Option<&str>) -> Option<DateTime<Local>> {
    value.and_then(parse_instant)
}
