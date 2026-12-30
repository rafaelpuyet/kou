//! Catch-up of the latest missed occurrence after startup or suspend; never accumulates missed runs.
use std::path::Path;

use chrono::{DateTime, Local};

use super::executions::read_executions;
use super::schedule::{Schedule, compute_previous_run_at};
use super::sessions::manual_routine_running;
use super::time::parse_iso_millis;

pub(crate) fn local_from_millis(ms: i64) -> Option<DateTime<Local>> {
    DateTime::<chrono::Utc>::from_timestamp_millis(ms).map(|dt| dt.with_timezone(&Local))
}

/// Sets the next run of a suspended recurring routine when its last occurrence was missed.
pub fn resolve_catch_up(
    data_dir: &Path,
    name: &str,
    schedule: &Schedule,
    since: Option<i64>,
    catch_up_pending: &mut bool,
    running: bool,
    now: DateTime<Local>,
) -> Option<DateTime<Local>> {
    if !*catch_up_pending || running || manual_routine_running(data_dir, name) {
        return None;
    }
    *catch_up_pending = false;
    if matches!(schedule, Schedule::Events | Schedule::Once { .. }) {
        return None;
    }
    let history = read_executions(data_dir, 5, Some(name), 0)
        .unwrap_or_default()
        .into_iter()
        .filter(|run| {
            !run.skip_reason
                .as_deref()
                .is_some_and(|reason| reason.starts_with("late by "))
        })
        .collect::<Vec<_>>();
    let last = history.last();
    let last_start = last.and_then(|run| parse_iso_millis(&run.started_at));
    let last_end = last.and_then(|run| parse_iso_millis(&run.ended_at));
    if let Schedule::Interval { ms } = schedule {
        let last_start = last_start?;
        let due = last
            .and_then(|run| run.next_run_at.as_deref())
            .and_then(parse_iso_millis)
            .unwrap_or_else(|| last_start.saturating_add(*ms));
        if since.is_none_or(|since| due >= since) {
            return local_from_millis(due);
        }
        return None;
    }
    let latest = compute_previous_run_at(schedule, now)?;
    if let Some(since) = since
        && latest.timestamp_millis() < since
    {
        return None;
    }
    let finished = last.and_then(|run| {
        match run
            .scheduled_at
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            // A present but unreadable scheduled time behaves like an invalid date: no skip.
            Some(scheduled) => parse_iso_millis(scheduled),
            None => match last_end {
                Some(end) => Some(end),
                None => last_start,
            },
        }
    });
    if finished.is_some_and(|finished| finished >= latest.timestamp_millis()) {
        return None;
    }
    Some(latest)
}
