// Nightly memory consolidation: reads the 03:50 window and the persisted memory, asks an
// injected generator for a plan, validates it and publishes the result idempotently.
use std::path::Path;

use chrono::{DateTime, Local};

use super::MemoryError;
use super::dreaming::{
    DREAMING_KEEP_DAYS, close_dreaming_run, dreaming_date, dreaming_index_path,
    ensure_dreaming_run, prune_dreaming_drafts, verified_dreaming_root,
};
use super::dreaming_publish::publish_plan;
use super::dreaming_sources::{dreaming_window, read_sources};
use super::dreaming_types::{DreamingPlan, DreamingReport, DreamingRunContext, DreamingSources};
use super::loader::MemoryOptions;
use super::path_util::read_optional_lossy;
use super::templates::MemoryLimits;

/// Runs one night end to end with an injected generator. A failed or invalid plan closes the
/// night as unfinished and leaves applied files untouched.
pub fn run_dreaming_night<F>(
    data_dir: &Path,
    opts: Option<&MemoryOptions>,
    limits: MemoryLimits,
    now: DateTime<Local>,
    generate: F,
) -> Result<DreamingReport, MemoryError>
where
    F: Fn(&DreamingSources) -> Result<DreamingPlan, MemoryError>,
{
    let date = dreaming_date(now);
    let _ = prune_dreaming_drafts(data_dir, opts, DREAMING_KEEP_DAYS, now);
    ensure_dreaming_run(data_dir, &date, now, opts);
    let index = read_optional_lossy(&dreaming_index_path(data_dir, opts)?)?;
    let sources = read_sources(data_dir, opts, &date, index)?;
    let plan = match generate(&sources) {
        Ok(plan) => plan,
        Err(error) => {
            close_dreaming_run(data_dir, &date, &error.to_string(), now, opts);
            return Err(error);
        }
    };
    let (changes_applied, proposals_written, index_lines_added) =
        match publish_plan(data_dir, opts, limits, &date, now, &plan) {
            Ok(counts) => counts,
            Err(error) => {
                close_dreaming_run(data_dir, &date, &error.to_string(), now, opts);
                return Err(error);
            }
        };
    close_dreaming_run(data_dir, &date, "ok", now, opts);
    Ok(DreamingReport {
        date,
        journal_present: sources.journal.is_some(),
        activity_entries: sources.activity.len(),
        notes_read: sources.notes.len(),
        changes_applied,
        proposals_written,
        index_lines_added,
    })
}

/// Prepares the run for a routine job when it is the system Dreaming routine.
pub fn dreaming_run_for_job(
    job: &crate::routine::RoutineJob,
    data_dir: &Path,
    opts: Option<&MemoryOptions>,
    now: DateTime<Local>,
) -> Result<Option<DreamingRunContext>, MemoryError> {
    if job.name != crate::routine::DREAMING_NAME || job.system != Some(true) {
        return Ok(None);
    }
    let date = dreaming_date(now);
    let _ = prune_dreaming_drafts(data_dir, opts, DREAMING_KEEP_DAYS, now);
    ensure_dreaming_run(data_dir, &date, now, opts);
    let root = verified_dreaming_root(data_dir, opts)?;
    let folder = root.join(&date);
    let (window_start, window_end) = dreaming_window(&date)
        .ok_or_else(|| MemoryError::invalid(format!("invalid dreaming date: {date}")))?;
    Ok(Some(DreamingRunContext {
        date,
        draft_root: folder.clone(),
        log_path: folder.join("log.md"),
        index_path: root.join("index.md"),
        window_start,
        window_end,
    }))
}

/// Closes the night for a prepared Dreaming run.
pub fn close_dreaming_job_run(
    context: &DreamingRunContext,
    outcome: &str,
    now: DateTime<Local>,
    opts: Option<&MemoryOptions>,
) {
    let data_dir = super::dreaming_publish::run_context_data_dir(context);
    close_dreaming_run(data_dir, &context.date, outcome, now, opts);
}
