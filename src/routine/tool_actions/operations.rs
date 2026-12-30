//! Repair, run and log actions for the routine tool.
use serde_json::{Value, json};

use super::super::manual_run::{preview_message_result, run_manual_routine};
use super::super::model::RoutineJob;
use super::super::path_repair::undo_routine_path_repair;
use super::super::sessions::active_routine_session;
use super::super::state::log_state;
use super::super::store::update_routine_jobs_with_backup;
use super::super::title::one_line;
use super::super::tool_helpers::{is_dreaming_run, repair_path_from_input};
use super::super::tool_schema::{RoutineJobToolDeps, RoutineToolInput};
use crate::review::redact;

pub(crate) async fn repair_action(
    deps: &RoutineJobToolDeps,
    input: &RoutineToolInput,
    action: &str,
    records: &mut [RoutineJob],
    index: usize,
    name: &str,
    current: &RoutineJob,
) -> Value {
    if deps.routine_run_name.is_some() || deps.non_interactive {
        return json!({ "ok": false, "error": "A background run cannot change routine paths. A person can request repair or reversal in chat." });
    }
    if deps.recover_sessions && matches!(active_routine_session(&deps.data_dir, name), Ok(Some(_)))
    {
        return json!({ "ok": false, "error": "Wait for the existing routine session to finish before changing its path." });
    }
    let now = deps
        .now
        .as_ref()
        .map(|now| now())
        .unwrap_or_else(super::super::time::now_iso);
    let next = if action == "undo_repair" {
        undo_routine_path_repair(current, &now)
    } else {
        repair_path_from_input(deps, current, input, &now)
    };
    let next = match next {
        Ok(next) => next,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    if let Err(error) = update_routine_jobs_with_backup(&deps.data_dir, |stored| {
        let Some(found) = stored.iter().position(|job| job.name == name) else {
            return Err(super::super::RoutineError::Invalid(format!(
                "job not found: {name}"
            )));
        };
        stored[found] = next.clone();
        Ok(())
    }) {
        return json!({ "ok": false, "error": error.to_string() });
    }
    records[index] = next;
    if let Some(on_change) = &deps.on_change {
        on_change(records.to_vec());
    }
    if action == "undo_repair" {
        json!({ "ok": true, "restored": name })
    } else {
        json!({
            "ok": true,
            "repaired": name,
            "verified": "The replacement is readable and the prompt was updated. The routine was not run.",
            "canUndo": true,
        })
    }
}

pub(crate) async fn run_action(
    deps: &RoutineJobToolDeps,
    name: &str,
    current: &RoutineJob,
) -> Value {
    if current.paused {
        return json!({ "ok": false, "error": format!("\"{name}\" is paused; resume it before running it.") });
    }
    if current.notifications.is_some() {
        return json!({ "ok": false, "error": format!("\"{name}\" has a notification intake and no scheduled run; there is no case to run manually.") });
    }
    if current.is_internal() {
        return json!({ "ok": false, "error": format!("\"{name}\" is an internal system routine and cannot be run manually.") });
    }
    if current.message.is_some() || current.view.is_some() {
        let preview = preview_message_result(current);
        let mut value = serde_json::to_value(preview).unwrap_or(Value::Null);
        if let Some(object) = value.as_object_mut()
            && let Some(view) = &current.view
        {
            object.insert(
                "widget".into(),
                serde_json::to_value(view).unwrap_or(Value::Null),
            );
        }
        return value;
    }
    match run_manual_routine(deps, current.clone(), None).await {
        Ok(result) => serde_json::to_value(result).unwrap_or(Value::Null),
        Err(error) => json!({ "ok": false, "error": error.to_string() }),
    }
}

pub(crate) async fn log_action(
    deps: &RoutineJobToolDeps,
    input: &RoutineToolInput,
    records: &[RoutineJob],
    name: &str,
    current: &RoutineJob,
) -> Value {
    let summary = input.summary.as_deref().unwrap_or("");
    if summary.trim().is_empty() {
        return json!({ "error": "missing summary for log action" });
    }
    let own_run = deps.routine_run_name.as_deref() == Some(name);
    if own_run && input.status.is_none() {
        return json!({ "ok": false, "error": "routine log requires status success or failed for your own run." });
    }
    let report = if own_run {
        deps.routine_report.clone()
    } else {
        None
    };
    if input
        .context
        .as_deref()
        .is_some_and(|context| !context.trim().is_empty())
    {
        return json!({ "ok": false, "error": "Use summary for the activity report. Private context goes on send_message." });
    }
    if input.journal == Some(true) {
        let dreaming = is_dreaming_run(records, deps.routine_run_name.as_deref());
        let Some(append) = &deps.append_dreaming_journal else {
            return json!({ "ok": false, "error": "journal: true applies to Dreaming's own state log." });
        };
        if !dreaming {
            return json!({ "ok": false, "error": "journal: true applies to Dreaming's own state log." });
        }
        if let Err(error) = append(summary.to_owned()).await {
            return json!({ "error": error });
        }
    }
    let now = deps.now.as_ref().map(|now| now());
    let state = match log_state(
        &deps.data_dir,
        name,
        summary,
        current.state_max_entries,
        now.as_deref(),
        input.status.as_deref(),
    ) {
        Ok(state) => state,
        Err(error) => return json!({ "error": error.to_string() }),
    };
    if let Some(report) = report {
        let mut guard = report
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.summary = Some(redact(&one_line(summary)).chars().take(800).collect());
        if let Some(status) = &input.status {
            guard.status = Some(status.clone());
        }
    }
    let mut value = json!({ "ok": true, "logged": name, "entries": state.entries.len() });
    if let Some(status) = &input.status {
        value["status"] = json!(status);
    }
    value
}
