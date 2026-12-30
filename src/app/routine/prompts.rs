//! Frozen system prompts for routine runs, dreaming nights and subagent routines.
use std::path::{Path, PathBuf};

use crate::agent::system::{SystemOptions, get_frozen_system};
use crate::app::config::EPHEMERAL_SESSION_ID;
use crate::memory::journal::{local_date, parse_journal_date};
use crate::memory::{MemoryLimits, verified_dreaming_root};
use crate::routine::DREAMING_PROMPT;
use crate::routine::ROUTINE_WORK;

use super::tools::previous_day;
use super::types::RoutineModelChoice;

pub const TODO_REVIEW_WORK: &str = r#"# Isolated task review

Some open tasks reached the moment when somebody should look at them again, and that somebody is you. The identifiers say which ones. The conversation they came from is not here, so the task has to tell you the goal, what was decided and what is missing. That chat's history can fill in a reply or a change of mind that the task does not mention. Being woken up gives you no new permission.

For each task, the question is what can move today. Something may have changed at the source since the last time, or somebody may have already solved it. If another run holds it, leave it to them. What is authorized and possible gets done now, taking the task with a reservation first. A paused or refused step stays that way even with the deadline close, and the rest of the goal can still advance. If you delegate something, collect it before closing, because nothing will wake this run again.

Leave the task better than you found it. If it was resolved, it closes with what proves it. If it moved, it keeps the new state, the next step and a next check at the moment when looking could bring something new, with time to act. If nothing changed and the plan still fits, it stays as it is.

Most reviews end without a word. The person hears about it when there is a decision that only they can make, or a result that changes something for them, and everything pending goes in the same message. Before asking, see whether they already answered or were already told. Asking again needs something new, or the time to decide running out.

This is not a routine, so there is nothing to log, pause or recreate. When the tasks are up to date, close with one `send_message`: its text is the message, or `[SILENT]` when nothing deserves one."#;

pub type RoutineModelFor = dyn Fn(Option<&str>) -> RoutineModelChoice + Send + Sync;

pub struct RoutinePromptDeps {
    pub data_dir: PathBuf,
    pub skills_dirs: Vec<PathBuf>,
    pub memory_dir: Option<String>,
    pub memory_limits: MemoryLimits,
    pub workdir_root: Option<PathBuf>,
    pub get_model: Box<dyn Fn() -> String + Send + Sync>,
    pub model_for: Box<RoutineModelFor>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoutineRole {
    Routine,
    Dreaming,
    TodoReview,
}

impl RoutineRole {
    pub fn channel(self) -> &'static str {
        match self {
            RoutineRole::Routine => "routine",
            RoutineRole::Dreaming => "dreaming",
            RoutineRole::TodoReview => "todo-review",
        }
    }

    pub fn prompt(self) -> &'static str {
        match self {
            RoutineRole::Dreaming => DREAMING_PROMPT,
            RoutineRole::TodoReview => TODO_REVIEW_WORK,
            RoutineRole::Routine => ROUTINE_WORK,
        }
    }
}

fn memory_option(deps: &RoutinePromptDeps) -> Option<String> {
    deps.memory_dir
        .as_ref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// Builds the frozen prompt for a routine subagent: no project context and no memory.
pub fn build_routine_subagent_system(
    deps: &RoutinePromptDeps,
    tool_names: &[String],
    channel: &str,
    profile: Option<&str>,
) -> Result<String, String> {
    let model = match profile.map(str::trim).filter(|value| !value.is_empty()) {
        Some(profile) => (deps.model_for)(Some(profile)).model,
        None => (deps.get_model)(),
    };
    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
    get_frozen_system(&SystemOptions {
        data_dir: deps.data_dir.clone(),
        agent_id: EPHEMERAL_SESSION_ID.to_owned(),
        skills_dirs: deps.skills_dirs.clone(),
        cwd: Some(cwd),
        session: Some(EPHEMERAL_SESSION_ID.to_owned()),
        session_name: None,
        model: Some(model),
        channel: Some(channel.to_owned()),
        context_window: None,
        memory_dir: memory_option(deps),
        tools: Some(tool_names.to_vec()),
        memory_limits: Some(deps.memory_limits),
        fresh: false,
        skip_project: true,
        skip_memory: true,
        scratch_dir: None,
        no_cache: true,
    })
    .map(|frozen| frozen.system)
    .map_err(|error| error.to_string())
}

/// Builds the frozen prompt for a routine, dreaming night or isolated task review.
pub fn build_routine_system(
    deps: &RoutinePromptDeps,
    routine_model: &str,
    tool_names: &[String],
    role: RoutineRole,
    draft_root: Option<&Path>,
) -> Result<String, String> {
    let cwd = match &deps.workdir_root {
        Some(root) => root.clone(),
        None => std::env::current_dir().map_err(|error| error.to_string())?,
    };
    let frozen = get_frozen_system(&SystemOptions {
        data_dir: deps.data_dir.clone(),
        agent_id: EPHEMERAL_SESSION_ID.to_owned(),
        skills_dirs: deps.skills_dirs.clone(),
        cwd: Some(cwd),
        session: Some(EPHEMERAL_SESSION_ID.to_owned()),
        session_name: None,
        model: Some(routine_model.to_owned()),
        channel: Some(role.channel().to_owned()),
        context_window: None,
        memory_dir: memory_option(deps),
        tools: Some(tool_names.to_vec()),
        memory_limits: Some(deps.memory_limits),
        fresh: true,
        skip_project: true,
        skip_memory: false,
        scratch_dir: None,
        no_cache: true,
    })
    .map_err(|error| error.to_string())?;
    let mut review_note = String::new();
    if role == RoutineRole::Dreaming
        && let Some(draft_root) = draft_root
    {
        let (start, _) = previous_day(chrono::Local::now());
        let review_date = local_date(start);
        let valid = parse_journal_date(&review_date).is_some();
        if valid {
            let index = verified_dreaming_root(&deps.data_dir, None)
                .map(|root| root.join("index.md"))
                .unwrap_or_else(|_| deps.data_dir.join("dreaming").join("index.md"));
            review_note = format!(
                "\nYou are reviewing {review_date}. Its journal is journal/default/{review_date}.md, with dated activity entries labeled by session, routine and source; this night's folder is {}, with log.md; its index is {}. Read them first.",
                draft_root.display(),
                index.display()
            );
        }
    }
    Ok(format!(
        "{}\n\n{}{}",
        frozen.system,
        role.prompt(),
        review_note
    ))
}
