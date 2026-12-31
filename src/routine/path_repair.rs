//! Verified routine path repair and undo, preserving the job's repair trail.
use std::fs;
use std::path::Path;

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::RoutineError;
use super::executions::RoutineExecution;
use super::model::{RoutineJob, RoutinePathRepair};
use super::validate::path_repairs_valid;

pub fn read_path_repairs(value: Option<&Value>) -> Option<Vec<RoutinePathRepair>> {
    let value = value?;
    let repairs: Vec<RoutinePathRepair> = serde_json::from_value(value.clone()).ok()?;
    path_repairs_valid(&repairs).then_some(repairs)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathRepairInput {
    pub old_path: String,
    pub new_path: String,
    pub summary: String,
    pub expected_updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionOutcome {
    pub ok: bool,
    pub started_at: String,
    pub error: Option<String>,
}

impl ExecutionOutcome {
    pub fn from_execution(execution: &RoutineExecution) -> Self {
        ExecutionOutcome {
            ok: execution.ok,
            started_at: execution.started_at.clone(),
            error: execution.error.clone(),
        }
    }
}

fn sha256_hex(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn has_control_or_delimiter(path: &str) -> bool {
    path.chars().any(|c| {
        c.is_control() || matches!(c, '`' | '"' | '\'' | '<' | '>' | '|' | ';' | '&' | '$')
    })
}

fn valid_path_literal(path: &str) -> bool {
    Path::new(path).is_absolute() && !has_control_or_delimiter(path)
}

fn literal_offset(prompt: &str, path: &str) -> Result<usize, String> {
    let Some(start) = prompt.find(path) else {
        return Err("The original path must appear exactly once in the routine prompt.".into());
    };
    if prompt[start + path.len()..].contains(path) {
        return Err("The original path must appear exactly once in the routine prompt.".into());
    }
    let before = prompt[..start].chars().next_back().unwrap_or(' ');
    let after = prompt[start + path.len()..].chars().next().unwrap_or(' ');
    let before_ok = before.is_whitespace() || matches!(before, '`' | '"' | '\'' | '(');
    let after_ok = after.is_whitespace() || matches!(after, '`' | '"' | '\'' | ')');
    if !before_ok || !after_ok {
        return Err(
            "The original path must be a complete literal, not part of another path.".into(),
        );
    }
    Ok(start)
}

fn verify_missing(path: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
        Ok(_) => Err("The original path still exists.".into()),
    }
}

fn verify_failure(
    last: Option<&ExecutionOutcome>,
    current: &RoutineJob,
    old_path: &str,
) -> Result<(), String> {
    let error = last
        .and_then(|outcome| outcome.error.as_deref())
        .unwrap_or("");
    let last_ok = last.is_some_and(|outcome| outcome.ok);
    let last_time = last.and_then(|outcome| super::time::parse_iso_millis(&outcome.started_at));
    let updated = super::time::parse_iso_millis(&current.updated_at);
    let missing_pattern = {
        let lower = error.to_lowercase();
        lower.contains("enoent")
            || lower.contains("no such file")
            || lower.contains("file not found")
            || lower.contains("path not found")
            || lower.contains("does not exist")
    };
    if last_ok
        || last_time
            .zip(updated)
            .is_none_or(|(started, updated)| started < updated)
        || !missing_pattern
        || !error.contains(old_path)
    {
        return Err(
            "The latest execution of the current definition must show this missing path.".into(),
        );
    }
    Ok(())
}

pub fn repair_routine_path<F>(
    current: &RoutineJob,
    input: &PathRepairInput,
    execution: Option<&ExecutionOutcome>,
    readable_path: F,
    at: &str,
) -> Result<RoutineJob, String>
where
    F: Fn(&str) -> Result<String, String>,
{
    if current.is_system()
        || current
            .script
            .as_deref()
            .is_some_and(|script| !script.is_empty())
        || current.prompt.trim().is_empty()
    {
        return Err(
            "Path repair applies only to a user routine with a prompt and no script.".into(),
        );
    }
    if current.updated_at != input.expected_updated_at {
        return Err(
            "The routine changed. Review the current definition before repairing it.".into(),
        );
    }
    let (old_path, new_path, summary) = (&input.old_path, &input.new_path, &input.summary);
    if !valid_path_literal(old_path)
        || !valid_path_literal(new_path)
        || Path::new(old_path).file_name() != Path::new(new_path).file_name()
    {
        return Err(
            "Use absolute paths with the same file name and no shell or prompt delimiters.".into(),
        );
    }
    let offset = literal_offset(&current.prompt, old_path)?;
    verify_failure(execution, current, old_path)?;
    let readable_old = readable_path(old_path)?;
    verify_missing(&readable_old)?;
    let replacement = readable_path(new_path)?;
    let metadata = fs::metadata(&replacement)
        .map_err(|error| format!("The replacement must be a regular file: {error}"))?;
    if !metadata.is_file() {
        return Err("The replacement must be a regular file.".into());
    }
    fs::File::open(&replacement)
        .map_err(|error| format!("The replacement is not readable: {error}"))?;
    let mut prompt = String::with_capacity(current.prompt.len() + new_path.len());
    prompt.push_str(&current.prompt[..offset]);
    prompt.push_str(new_path);
    prompt.push_str(&current.prompt[offset + old_path.len()..]);
    let repair = RoutinePathRepair {
        at: at.to_owned(),
        summary: summary.clone(),
        old_path: old_path.clone(),
        new_path: new_path.clone(),
        offset: offset as u64,
        repaired_hash: sha256_hex(&prompt),
    };
    let mut next = current.clone();
    next.prompt = prompt;
    next.updated_at = at.to_owned();
    next.path_repairs = Some(current.path_repairs.clone().unwrap_or_default());
    if let Some(repairs) = &mut next.path_repairs {
        repairs.push(repair);
    }
    Ok(next)
}

pub fn undo_routine_path_repair(current: &RoutineJob, at: &str) -> Result<RoutineJob, String> {
    let repairs = current.path_repairs.clone().unwrap_or_default();
    let Some(repair) = repairs.last().cloned() else {
        return Err("There is no recorded path repair to undo.".into());
    };
    if sha256_hex(&current.prompt) != repair.repaired_hash {
        return Err(
            "The prompt changed since the repair. Review the current prompt before restoring the path."
                .into(),
        );
    }
    let start = usize::try_from(repair.offset)
        .map_err(|_| "The recorded repair offset is invalid.".to_owned())?;
    let end = start
        .checked_add(repair.new_path.len())
        .filter(|end| *end <= current.prompt.len())
        .ok_or_else(|| "The recorded repair offset is invalid.".to_owned())?;
    let mut prompt = String::new();
    prompt.push_str(&current.prompt[..start]);
    prompt.push_str(&repair.old_path);
    prompt.push_str(&current.prompt[end..]);
    let mut next = current.clone();
    next.prompt = prompt;
    next.updated_at = at.to_owned();
    let remaining = repairs[..repairs.len() - 1].to_vec();
    next.path_repairs = Some(remaining);
    Ok(next)
}

/// Applies a verified repair to the persisted store with a `.bak` copy and rollback on failure.
pub fn repair_saved_path<F>(
    data_dir: &Path,
    name: &str,
    input: &PathRepairInput,
    readable_path: F,
    at: &str,
) -> Result<RoutineJob, RoutineError>
where
    F: Fn(&str) -> Result<String, String>,
{
    let mut last_execution = None;
    let records = super::store::load_routine_jobs(data_dir)?;
    let current = records
        .into_iter()
        .find(|job| job.name == name)
        .ok_or_else(|| RoutineError::Invalid(format!("job not found: {name}")))?;
    let history = super::executions::read_executions(data_dir, 1, Some(name), 0)?;
    if let Some(execution) = history.last() {
        last_execution = Some(ExecutionOutcome::from_execution(execution));
    }
    let next = repair_routine_path(&current, input, last_execution.as_ref(), readable_path, at)
        .map_err(RoutineError::Invalid)?;
    super::store::update_routine_jobs_with_backup(data_dir, |records| {
        let Some(index) = records.iter().position(|job| job.name == name) else {
            return Err(RoutineError::Invalid(format!("job not found: {name}")));
        };
        if records[index].updated_at != input.expected_updated_at {
            return Err(RoutineError::Invalid(
                "The routine changed. Review the current definition before repairing it.".into(),
            ));
        }
        records[index] = next.clone();
        Ok(next.clone())
    })
}

pub fn undo_saved_path(data_dir: &Path, name: &str, at: &str) -> Result<RoutineJob, RoutineError> {
    super::store::update_routine_jobs_with_backup(data_dir, |records| {
        let Some(index) = records.iter().position(|job| job.name == name) else {
            return Err(RoutineError::Invalid(format!("job not found: {name}")));
        };
        let next = undo_routine_path_repair(&records[index], at).map_err(RoutineError::Invalid)?;
        records[index] = next.clone();
        Ok(next.clone())
    })
}
