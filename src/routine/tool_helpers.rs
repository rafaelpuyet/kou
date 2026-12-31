//! Helpers shared by the routine tool: session binding, prompt checks and path repair input.
use super::defaults::DREAMING_NAME;
use super::executions::read_executions;
use super::model::{RoutineJob, RoutineJobDef};
use super::path_repair::{ExecutionOutcome, PathRepairInput, repair_routine_path};
use super::tool_schema::{RoutineJobToolDeps, RoutineToolInput};
use crate::session::SessionStore;

pub fn is_dreaming_run(records: &[RoutineJob], run_name: Option<&str>) -> bool {
    run_name == Some(DREAMING_NAME)
        && records
            .iter()
            .any(|record| record.name == DREAMING_NAME && record.is_system())
}

pub fn repair_path_from_input(
    deps: &RoutineJobToolDeps,
    current: &RoutineJob,
    input: &RoutineToolInput,
    now: &str,
) -> Result<RoutineJob, String> {
    let old_path = input.old_path.as_deref();
    let new_path = input.new_path.as_deref();
    let summary = input
        .summary
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let expected_updated_at = input.expected_updated_at.as_deref();
    let (Some(old_path), Some(new_path), Some(summary), Some(expected_updated_at)) =
        (old_path, new_path, summary, expected_updated_at)
    else {
        return Err(
            "A path repair needs both paths, supporting evidence, and updatedAt from the current routine."
                .into(),
        );
    };
    let Some(readable) = &deps.readable_repair_path else {
        return Err("Path verification is unavailable in this context.".into());
    };
    let history = read_executions(&deps.data_dir, 1, Some(&current.name), 0)
        .map_err(|error| error.to_string())?;
    let execution = history.last().map(ExecutionOutcome::from_execution);
    repair_routine_path(
        current,
        &PathRepairInput {
            old_path: old_path.to_owned(),
            new_path: new_path.to_owned(),
            summary: summary.to_owned(),
            expected_updated_at: expected_updated_at.to_owned(),
        },
        execution.as_ref(),
        |path| readable(path),
        now,
    )
}

pub fn resolve_routine_session(
    data_dir: &std::path::Path,
    requested: &str,
) -> Result<String, String> {
    let wanted = requested.trim();
    if wanted.is_empty() {
        return Err("missing sessionId: pass a chat session id from sessions".into());
    }
    let db = crate::storage::open_db(data_dir).map_err(|error| error.to_string())?;
    let store = SessionStore::open(db);
    let sessions = store.list_sessions().map_err(|error| error.to_string())?;
    let Some(session) = sessions.into_iter().find(|session| session.id == wanted) else {
        return Err(format!("unknown session id: {wanted}"));
    };
    Ok(session.id)
}

pub fn system_routine_rejection(name: &str, verb: &str) -> String {
    super::system_routine_message(name, verb)
}

/// The live tool requires a meaningful prompt even though old definitions are still loadable.
pub fn assert_prompt_usable(def: &RoutineJobDef) -> Result<(), String> {
    if def.no_agent || def.message.is_some() || def.view.is_some() {
        return Ok(());
    }
    if def
        .script
        .as_deref()
        .is_some_and(|script| !script.trim().is_empty())
    {
        return Ok(());
    }
    let has_skills = def.skills.as_ref().is_some_and(|skills| !skills.is_empty());
    if def.prompt.trim().chars().count() < 8 && !has_skills {
        return Err("prompt cannot be empty".into());
    }
    Ok(())
}

pub fn error_message(error: impl std::fmt::Display) -> String {
    error.to_string()
}
