use std::path::{Path, PathBuf};

use chrono::{DateTime, Local};

use crate::atomic::write_atomic;

use super::MemoryError;
use super::dreaming::verified_dreaming_root;
use super::dreaming_types::{DreamingChange, DreamingPlan, DreamingProposal, DreamingRunContext};
use super::loader::{MemoryOptions, profile_dir};
use super::note_path::key_path;
use super::notes::MemoryStore;
use super::path_util::{absolute, contains_path, read_optional_lossy, relative_key, resolve_real};
use super::templates::MemoryLimits;
use super::watchdog::{scrub_memory_content, validate_memory_write};

fn slugify(subject: &str) -> String {
    let slug: String = subject
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect();
    let trimmed = slug.trim_matches('-').to_owned();
    if trimmed.is_empty() {
        "note".to_owned()
    } else {
        trimmed
    }
}

fn safe_relative_path(path: &str) -> Result<String, MemoryError> {
    let key = path.trim().replace('\\', "/");
    let invalid_char = key.contains(':') || key.chars().any(|c| c.is_control());
    let invalid_part = key.split('/').any(|part| {
        part.is_empty() || part == "." || part == ".." || part.ends_with('.') || part.ends_with(' ')
    });
    if key.is_empty() || key.starts_with('/') || invalid_char || invalid_part {
        return Err(MemoryError::invalid(format!(
            "proposal path is not a safe relative path: {path}"
        )));
    }
    if !key.to_lowercase().ends_with(".md") {
        return Err(MemoryError::invalid("A proposal path must end with .md."));
    }
    Ok(key)
}

fn proposal_target(
    root: &Path,
    date: &str,
    proposal: &DreamingProposal,
) -> Result<(PathBuf, String), MemoryError> {
    let raw = proposal.path.trim();
    let (relative, index_path) = if raw.is_empty() {
        let name = format!("proposal-{}.md", slugify(&proposal.subject));
        (name.clone(), format!("{date}/{name}"))
    } else {
        let safe = safe_relative_path(raw)?;
        if safe.starts_with(&format!("{date}/")) {
            let relative = safe[date.len() + 1..].to_owned();
            (relative, safe)
        } else {
            (safe.clone(), format!("{date}/{safe}"))
        }
    };
    let folder = root.join(date);
    let target = folder.join(&relative);
    if !contains_path(&resolve_real(&folder)?, &resolve_real(&target)?) {
        return Err(MemoryError::invalid(
            "proposal path is outside the night folder.",
        ));
    }
    Ok((target, index_path))
}

fn profile_keys(data_dir: &Path) -> (String, String) {
    let base = absolute(data_dir);
    let profile_key = relative_key(&base, &profile_dir(data_dir));
    (
        format!("{profile_key}/USER.md"),
        format!("{profile_key}/MEMORY.md"),
    )
}

fn validate_change_shape(
    data_dir: &Path,
    limits: MemoryLimits,
    change: &DreamingChange,
) -> Result<(), MemoryError> {
    let key = key_path(&change.path)?;
    let (user_key, memory_key) = profile_keys(data_dir);
    if key == user_key || key == memory_key {
        let profile_root = resolve_real(&profile_dir(data_dir))?;
        let name = if key == user_key {
            "USER.md"
        } else {
            "MEMORY.md"
        };
        validate_memory_write(
            &profile_root.join(name),
            &profile_root,
            &change.content,
            Some(&limits),
        )?;
    } else {
        if key.starts_with("journal/") || key.starts_with("profiles/") {
            return Err(MemoryError::invalid(
                "Path is outside the memory notes for the current profile.",
            ));
        }
        scrub_memory_content(&change.content)?;
    }
    Ok(())
}

struct PlannedChange<'a> {
    change: &'a DreamingChange,
    version: Option<String>,
}

fn plan_changes<'a>(
    store: &MemoryStore,
    data_dir: &Path,
    limits: MemoryLimits,
    changes: &'a [DreamingChange],
) -> Result<Vec<PlannedChange<'a>>, MemoryError> {
    let mut planned = Vec::new();
    for change in changes {
        validate_change_shape(data_dir, limits, change)?;
        let key = key_path(&change.path)?;
        match store.read_raw(&key) {
            Ok(current) => {
                if current.content == change.content {
                    continue;
                }
                if change.version.as_deref() != Some(current.version.as_str()) {
                    return Err(MemoryError::invalid(
                        "Memory version changed. Read the current raw note before editing.",
                    ));
                }
                planned.push(PlannedChange {
                    change,
                    version: Some(current.version),
                });
            }
            Err(_) => {
                if change.version.is_some() {
                    return Err(MemoryError::invalid(
                        "Memory version changed. Read the current raw note before editing.",
                    ));
                }
                planned.push(PlannedChange {
                    change,
                    version: None,
                });
            }
        }
    }
    Ok(planned)
}

fn append_log(folder: &Path, text: &str) -> Result<(), MemoryError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let log = folder.join("log.md");
    let body = read_optional_lossy(&log)?.unwrap_or_default();
    if body.contains(trimmed) {
        return Ok(());
    }
    let mut next = body;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(trimmed);
    next.push('\n');
    write_atomic(&log, &next)?;
    Ok(())
}

fn append_index_lines(
    data_dir: &Path,
    opts: Option<&MemoryOptions>,
    date: &str,
    hour: &str,
    lines: &[(DreamingProposal, String)],
) -> Result<usize, MemoryError> {
    let index_path = super::dreaming::dreaming_index_path(data_dir, opts)?;
    let mut body =
        read_optional_lossy(&index_path)?.unwrap_or_else(|| "# Dreaming index\n".to_owned());
    let mut added = 0;
    for (proposal, path) in lines {
        let subject = proposal.subject.trim();
        let state = proposal.state.as_str();
        let suffix = format!(" | {subject} | {state} | {path}");
        let prefix = format!("{date} |");
        let already = body
            .lines()
            .any(|line| line.starts_with(&prefix) && line.ends_with(&suffix));
        if already {
            continue;
        }
        let line = format!("{date} | {hour} | {subject} | {state} | {path}");
        if !body.ends_with('\n') {
            body.push('\n');
        }
        body.push_str(&line);
        body.push('\n');
        added += 1;
    }
    if added > 0 {
        write_atomic(&index_path, &body)?;
    }
    Ok(added)
}

fn validate_proposals(
    root: &Path,
    date: &str,
    proposals: &[DreamingProposal],
) -> Result<Vec<(String, PathBuf)>, MemoryError> {
    let mut out = Vec::with_capacity(proposals.len());
    for proposal in proposals {
        if proposal.subject.trim().is_empty() {
            return Err(MemoryError::invalid("A proposal needs a subject."));
        }
        let (target, index_path) = proposal_target(root, date, proposal)?;
        out.push((index_path, target));
    }
    Ok(out)
}

pub(super) fn publish_plan(
    data_dir: &Path,
    opts: Option<&MemoryOptions>,
    limits: MemoryLimits,
    date: &str,
    now: DateTime<Local>,
    plan: &DreamingPlan,
) -> Result<(usize, usize, usize), MemoryError> {
    let root = verified_dreaming_root(data_dir, opts)?;
    let targets = validate_proposals(&root, date, &plan.proposals)?;
    let store = MemoryStore::new(data_dir, &opts.cloned().unwrap_or_default(), limits)?;
    let planned = plan_changes(&store, data_dir, limits, &plan.changes)?;

    let mut changes_applied = 0;
    let mut proposals_written = 0;
    for item in planned {
        let written = store.write(
            &item.change.path,
            &item.change.content,
            item.version.as_deref(),
        )?;
        if written.changed {
            changes_applied += 1;
        }
    }
    for (proposal, (_, target)) in plan.proposals.iter().zip(targets.iter()) {
        let existing = read_optional_lossy(target)?;
        if existing.as_deref() == Some(proposal.content.as_str()) {
            continue;
        }
        write_atomic(target, &proposal.content)?;
        proposals_written += 1;
    }
    let folder = root.join(date);
    append_log(&folder, &plan.log)?;
    let index_entries: Vec<(DreamingProposal, String)> = plan
        .proposals
        .iter()
        .cloned()
        .zip(targets.into_iter().map(|(index_path, _)| index_path))
        .collect();
    let hour = super::journal::local_time(now);
    let index_lines_added = append_index_lines(data_dir, opts, date, &hour, &index_entries)?;
    Ok((changes_applied, proposals_written, index_lines_added))
}

pub(super) fn run_context_data_dir(context: &DreamingRunContext) -> &Path {
    context.data_dir_hint()
}
