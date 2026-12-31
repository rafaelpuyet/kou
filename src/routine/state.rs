use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use super::RoutineError;
use super::time::{now_iso, parse_iso_millis};

pub const DEFAULT_MAX_ENTRIES: i64 = 5;
pub const ABSOLUTE_MAX_ENTRIES: i64 = 20;
pub const DIGEST_PREFIX: &str = "For digest: ";
pub const DIGEST_WINDOW_MS: i64 = 14 * 86_400_000;

static STATE_LOCK: Mutex<()> = Mutex::new(());

fn lock_state() -> MutexGuard<'static, ()> {
    STATE_LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StateEntry {
    pub summary: String,
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoutineState {
    pub entries: Vec<StateEntry>,
}

pub fn state_file_path(data_dir: &Path, name: &str) -> PathBuf {
    data_dir
        .join("routine")
        .join("state")
        .join(format!("{name}.json"))
}

pub fn effective_max_entries(n: Option<i64>) -> usize {
    match n {
        Some(value) if value > 0 => value.min(ABSOLUTE_MAX_ENTRIES) as usize,
        _ => DEFAULT_MAX_ENTRIES as usize,
    }
}

fn keep_recent_entries(entries: Vec<StateEntry>, cap: usize, timestamp: &str) -> Vec<StateEntry> {
    let recent_indices: BTreeSet<usize> = entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| !entry.summary.starts_with(DIGEST_PREFIX))
        .map(|(index, _)| index)
        .rev()
        .take(cap)
        .collect();
    let since = parse_iso_millis(timestamp).map(|now| now - DIGEST_WINDOW_MS);
    let mut seen = BTreeSet::new();
    let mut pending: Vec<usize> = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        if !entry.summary.starts_with(DIGEST_PREFIX) {
            continue;
        }
        let Some(since) = since else {
            continue;
        };
        let Some(entry_time) = parse_iso_millis(&entry.timestamp) else {
            continue;
        };
        if entry_time < since || !seen.insert(entry.summary.clone()) {
            continue;
        }
        pending.push(index);
    }
    let skip = pending.len().saturating_sub(ABSOLUTE_MAX_ENTRIES as usize);
    let retained: BTreeSet<usize> = pending.into_iter().skip(skip).collect();
    entries
        .into_iter()
        .enumerate()
        .filter(|(index, _)| recent_indices.contains(index) || retained.contains(index))
        .map(|(_, entry)| entry)
        .collect()
}

pub fn load_state(data_dir: &Path, name: &str) -> Result<RoutineState, RoutineError> {
    let path = state_file_path(data_dir, name);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(RoutineState::default());
        }
        Err(error) => {
            return Err(RoutineError::Invalid(format!(
                "routine state unreadable: {} ({error})",
                path.display()
            )));
        }
    };
    let data: serde_json::Value = serde_json::from_str(&raw).map_err(|_| {
        RoutineError::Corrupt(format!(
            "routine state corrupted: invalid JSON in {}",
            path.display()
        ))
    })?;
    let entries = data
        .as_object()
        .and_then(|object| object.get("entries"))
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| {
            RoutineError::Corrupt(format!(
                "routine state corrupted: expected {{ entries: [] }} in {}",
                path.display()
            ))
        })?;
    let entries = entries
        .iter()
        .filter_map(|entry| {
            let object = entry.as_object()?;
            let summary = object.get("summary")?.as_str()?.to_owned();
            let timestamp = object.get("timestamp")?.as_str()?.to_owned();
            let status = object
                .get("status")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned);
            Some(StateEntry {
                summary,
                timestamp,
                status,
            })
        })
        .collect();
    Ok(RoutineState { entries })
}

fn write_state(data_dir: &Path, name: &str, state: &RoutineState) -> Result<(), RoutineError> {
    let path = state_file_path(data_dir, name);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let serialized = format!("{}\n", serde_json::to_string_pretty(state)?);
    crate::atomic::write_atomic(&path, &serialized)?;
    Ok(())
}

pub fn log_state(
    data_dir: &Path,
    name: &str,
    summary: &str,
    max_entries: Option<i64>,
    now: Option<&str>,
    status: Option<&str>,
) -> Result<RoutineState, RoutineError> {
    let _guard = lock_state();
    let mut state = load_state(data_dir, name)?;
    let timestamp = now.map(str::to_owned).unwrap_or_else(now_iso);
    state.entries.push(StateEntry {
        summary: summary.to_owned(),
        timestamp: timestamp.clone(),
        status: status.map(str::to_owned),
    });
    state.entries = keep_recent_entries(
        state.entries,
        effective_max_entries(max_entries),
        &timestamp,
    );
    write_state(data_dir, name, &state)?;
    Ok(state)
}

pub fn clear_state(data_dir: &Path, name: &str) -> Result<(), RoutineError> {
    let _guard = lock_state();
    write_state(data_dir, name, &RoutineState::default())
}

pub fn read_raw_state(data_dir: &Path, name: &str) -> Result<Option<String>, RoutineError> {
    let path = state_file_path(data_dir, name);
    match fs::read_to_string(&path) {
        Ok(raw) => Ok(Some(raw)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

pub fn restore_raw_state(data_dir: &Path, name: &str, raw: &str) -> Result<(), RoutineError> {
    let _guard = lock_state();
    let path = state_file_path(data_dir, name);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    crate::atomic::write_atomic(&path, raw)?;
    Ok(())
}

pub fn delete_state(data_dir: &Path, name: &str) -> Result<(), RoutineError> {
    let _guard = lock_state();
    let path = state_file_path(data_dir, name);
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub fn format_state_for_prompt(entries: &[StateEntry], char_cap: usize) -> String {
    if entries.is_empty() {
        return String::new();
    }
    let mut lines: Vec<String> = entries
        .iter()
        .map(|entry| {
            let date: String = entry.timestamp.chars().take(10).collect();
            let status = entry
                .status
                .as_ref()
                .map(|value| format!(" [{value}]"))
                .unwrap_or_default();
            format!("- [{date}]{status} {}", entry.summary)
        })
        .collect();
    loop {
        let block = format!("## Previous run state\n{}", lines.join("\n"));
        if block.chars().count() <= char_cap {
            return block;
        }
        if lines.len() == 1 {
            let suffix = "… (see routine get_state)";
            let suffix_len = suffix.chars().count();
            if char_cap > suffix_len {
                let truncated: String = block.chars().take(char_cap - suffix_len).collect();
                return format!("{truncated}{suffix}");
            }
            return String::new();
        }
        lines.remove(0);
    }
}
