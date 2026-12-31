//! Due rules and state transitions for todo follow-up.
use std::collections::BTreeMap;
use std::path::Path;

use chrono::{Local, NaiveDate, TimeZone};

use crate::tools::todo::{TodoError, TodoItem, load_todo_items};

use super::model::*;

pub(super) fn deadline_time(due: Option<&str>) -> Option<i64> {
    let raw = due.map(str::trim).unwrap_or("");
    if raw.is_empty() {
        return None;
    }
    let (year, month, day) = if let Some(captures) = ISO_DATE.captures(raw) {
        (
            captures[1].parse::<i32>().ok()?,
            captures[2].parse::<u32>().ok()?,
            captures[3].parse::<u32>().ok()?,
        )
    } else if let Some(captures) = DMY_DATE.captures(raw) {
        (
            captures[3].parse::<i32>().ok()?,
            captures[2].parse::<u32>().ok()?,
            captures[1].parse::<u32>().ok()?,
        )
    } else {
        return parse_iso_timestamp(Some(raw));
    };
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let naive = date.and_hms_milli_opt(23, 59, 59, 999)?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|value| value.timestamp_millis())
}

struct CheckTimes {
    first_fallback: f64,
    deadline: Option<f64>,
    predeadline: Option<f64>,
}

fn check_times(item: &TodoItem, now_ms: i64) -> CheckTimes {
    let reference = parse_iso_timestamp(Some(&item.updated_at))
        .or_else(|| parse_iso_timestamp(Some(&item.created_at)))
        .unwrap_or(now_ms) as f64;
    let regular = reference + TODO_FOLLOWUP_DEFAULT_MS as f64;
    let Some(deadline) = deadline_time(item.due.as_deref()).map(|value| value as f64) else {
        return CheckTimes {
            first_fallback: regular,
            deadline: None,
            predeadline: None,
        };
    };
    if deadline < reference {
        return CheckTimes {
            first_fallback: regular,
            deadline: Some(deadline),
            predeadline: None,
        };
    }
    let predeadline = (deadline - TODO_FOLLOWUP_DEADLINE_LEAD_MS as f64).max(reference);
    let first_fallback = regular
        .min(reference + (deadline - reference) / 2.0)
        .min(predeadline);
    CheckTimes {
        first_fallback,
        deadline: Some(deadline),
        predeadline: Some(predeadline),
    }
}

fn eligible_at(item: &TodoItem, state: Option<&TodoFollowupItemState>, now_ms: i64) -> f64 {
    let entry = state.cloned().unwrap_or_default();
    let times = check_times(item, now_ms);
    let explicit_raw = item
        .next_check_at
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let explicit_ms = explicit_raw
        .filter(|raw| entry.last_checked_next_check_at.as_deref() != Some(*raw))
        .and_then(|raw| parse_iso_timestamp(Some(raw)))
        .map(|value| value as f64);
    let last_success = parse_iso_timestamp(entry.last_success_at.as_deref())
        .filter(|_| entry.last_success_updated_at.as_deref() == Some(item.updated_at.as_str()))
        .map(|value| value as f64);
    let mut fallback = times.first_fallback;
    if let Some(last_success) = last_success {
        let mut next_after = last_success + TODO_FOLLOWUP_DAILY_MS as f64;
        if let (Some(deadline), Some(predeadline)) = (times.deadline, times.predeadline)
            && predeadline > last_success
        {
            next_after = next_after.min(predeadline);
            let remaining = deadline - last_success;
            if explicit_ms.is_none()
                && deadline > last_success
                && remaining / 2.0 >= TODO_FOLLOWUP_DEFAULT_MS as f64
            {
                next_after = next_after
                    .min(last_success + (remaining / 2.0).min(TODO_FOLLOWUP_DAILY_MS as f64));
            }
        }
        fallback = times.first_fallback.max(next_after);
    }
    if let Some(explicit_ms) = explicit_ms {
        if let Some(predeadline) = times.predeadline {
            let pending = last_success.is_none_or(|success| success < predeadline);
            if pending && explicit_ms > predeadline {
                return predeadline;
            }
        }
        return explicit_ms;
    }
    fallback
}

pub fn is_due(item: &TodoItem, state: Option<&TodoFollowupItemState>, now_ms: i64) -> bool {
    if let Some(retry_at) =
        parse_iso_timestamp(state.and_then(|entry| entry.next_attempt_at.as_deref()))
        && retry_at > now_ms
    {
        return false;
    }
    eligible_at(item, state, now_ms) <= now_ms as f64
}

pub(super) fn session_of(item: &TodoItem, default_id: &str) -> String {
    item.session_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(default_id)
        .to_owned()
}

pub(super) fn prune_state(
    state: &mut TodoFollowupState,
    items_by_id: &BTreeMap<String, TodoItem>,
) -> bool {
    let mut changed = false;
    let ids: Vec<String> = state.items.keys().cloned().collect();
    for id in ids {
        let Some(item) = items_by_id.get(&id) else {
            state.items.remove(&id);
            changed = true;
            continue;
        };
        let mut remove = false;
        if let Some(entry) = state.items.get_mut(&id) {
            if item.next_check_at.is_none() && entry.last_checked_next_check_at.is_some() {
                entry.last_checked_next_check_at = None;
                changed = true;
            }
            remove = entry.is_empty();
        }
        if remove {
            state.items.remove(&id);
            changed = true;
        }
    }
    changed
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewSnapshot {
    pub updated_at: String,
    pub triggered_next_check_at: Option<String>,
}

pub fn snapshot_of(items: &[TodoItem]) -> BTreeMap<String, ReviewSnapshot> {
    items
        .iter()
        .map(|item| {
            (
                item.id.clone(),
                ReviewSnapshot {
                    updated_at: item.updated_at.clone(),
                    triggered_next_check_at: item
                        .next_check_at
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_owned),
                },
            )
        })
        .collect()
}

pub(super) fn items_by_id(data_dir: &Path) -> Result<BTreeMap<String, TodoItem>, TodoError> {
    let store = load_todo_items(data_dir)?;
    Ok(store
        .items
        .into_iter()
        .map(|item| (item.id.clone(), item))
        .collect())
}

pub fn select_due_items(
    data_dir: &Path,
    session_id: &str,
    candidate_ids: Option<&[String]>,
    now_ms: i64,
) -> Result<Vec<TodoItem>, TodoError> {
    let by_id = items_by_id(data_dir)?;
    let state = load_todo_followup_state(data_dir);
    let default_id = default_session_id(data_dir);
    let selected = match candidate_ids {
        Some(ids) => ids
            .iter()
            .filter_map(|id| by_id.get(id).cloned())
            .collect::<Vec<_>>(),
        None => by_id.values().cloned().collect(),
    };
    Ok(selected
        .into_iter()
        .filter(|item| {
            session_of(item, &default_id) == session_id
                && is_due(item, state.items.get(&item.id), now_ms)
        })
        .collect())
}

fn apply_success(
    state: &mut TodoFollowupState,
    by_id: &BTreeMap<String, TodoItem>,
    ids: &[String],
    snapshots: &BTreeMap<String, ReviewSnapshot>,
    done_ms: i64,
) {
    prune_state(state, by_id);
    let done_at = iso_of(done_ms);
    for id in ids {
        let (Some(snapshot), Some(item)) = (snapshots.get(id), by_id.get(id)) else {
            continue;
        };
        let entry = state.items.entry(id.clone()).or_default();
        entry.last_success_at = Some(done_at.clone());
        entry.last_success_updated_at = Some(snapshot.updated_at.clone());
        entry.attempts = None;
        entry.next_attempt_at = None;
        let explicit = item
            .next_check_at
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let explicit_ms = explicit.and_then(|value| parse_iso_timestamp(Some(value)));
        if explicit.is_some()
            && explicit == snapshot.triggered_next_check_at.as_deref()
            && explicit_ms.is_some_and(|ms| ms <= done_ms)
        {
            entry.last_checked_next_check_at = explicit.map(str::to_owned);
        } else {
            entry.last_checked_next_check_at = None;
        }
    }
}

fn apply_failure(
    state: &mut TodoFollowupState,
    by_id: &BTreeMap<String, TodoItem>,
    ids: &[String],
    failed_ms: i64,
) {
    prune_state(state, by_id);
    for id in ids {
        if !by_id.contains_key(id) {
            continue;
        }
        let entry = state.items.entry(id.clone()).or_default();
        let attempts = entry.attempts.unwrap_or(0) + 1;
        entry.attempts = Some(attempts);
        entry.next_attempt_at = Some(iso_of(failed_ms + todo_followup_retry_delay(attempts)));
    }
}

pub(super) fn mark_success(
    data_dir: &Path,
    ids: &[String],
    snapshots: &BTreeMap<String, ReviewSnapshot>,
    done_ms: i64,
) -> Result<(), TodoError> {
    let _guard = STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let by_id = items_by_id(data_dir)?;
    let path = todo_followup_state_file(data_dir);
    let mut state = read_state(&path);
    apply_success(&mut state, &by_id, ids, snapshots, done_ms);
    write_state(&path, &state).map_err(TodoError::Io)
}

pub(super) fn mark_failure(
    data_dir: &Path,
    ids: &[String],
    failed_ms: i64,
) -> Result<(), TodoError> {
    let _guard = STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let by_id = items_by_id(data_dir)?;
    let path = todo_followup_state_file(data_dir);
    let mut state = read_state(&path);
    apply_failure(&mut state, &by_id, ids, failed_ms);
    write_state(&path, &state).map_err(TodoError::Io)
}
