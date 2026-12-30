//! Routine tool action dispatch and list/state inspection.
mod create;
mod edit;
mod operations;

use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::executions::recent_results;
use super::jobs::{is_valid_routine_name, routine_title};
use super::jobs_types::RoutineSkillDeps;
use super::model::RoutineJob;
use super::state::load_state;
use super::store::load_routine_jobs;
use super::title::one_line;
use super::tool::random_uuid;
use super::tool_helpers::system_routine_rejection;
use super::tool_schema::{RoutineJobToolDeps, RoutineToolInput};
use crate::session::SessionStore;

pub(super) use create::create_record;
pub(super) use edit::{delete_action, edit_action, pause_action};
pub(super) use operations::{log_action, repair_action, run_action};

pub(super) async fn execute_action(
    deps: &RoutineJobToolDeps,
    input: &RoutineToolInput,
    widget: Option<super::model::RoutineView>,
) -> Value {
    let action = input.action.as_str();
    let title = one_line(input.title.as_deref().unwrap_or(""));
    if input.title.is_some() && (title.is_empty() || title.chars().count() > 96) {
        return json!({ "error": "Use a title of 1 to 96 characters." });
    }
    let generate =
        action == "create" && input.name.as_deref().unwrap_or("").is_empty() && !title.is_empty();
    let name = if generate {
        random_uuid()
    } else {
        input.name.as_deref().unwrap_or("").trim().to_owned()
    };
    let mut records = match load_routine_jobs(&deps.data_dir) {
        Ok(records) => records,
        Err(error) => return json!({ "error": error.to_string() }),
    };
    let idx = records.iter().position(|record| record.name == name);
    if action == "list" {
        return list_records(deps, &records);
    }
    if action == "create" {
        return create_record(deps, input, &mut records, &name, &title, generate, widget).await;
    }
    if name.is_empty() {
        return json!({ "error": "missing job name" });
    }
    if action == "get_state" && is_valid_routine_name(&name) {
        let state = match load_state(&deps.data_dir, &name) {
            Ok(state) => state,
            Err(error) => return json!({ "error": error.to_string() }),
        };
        let history = match recent_results(&deps.data_dir, &name) {
            Ok(history) => history,
            Err(error) => return json!({ "error": error.to_string() }),
        };
        if idx.is_some() || !history.is_empty() {
            let evidence = if history.is_empty() {
                "No execution records available. Whether this routine ran before is unknown."
            } else {
                "Up to five retained results, newest first. Unlisted executions are unknown. The current schedule cannot establish past runs."
            };
            return json!({
                "ok": true,
                "name": name,
                "entries": state.entries,
                "history": history,
                "evidence": evidence,
            });
        }
    }
    let Some(index) = idx else {
        return json!({ "error": format!("job not found: {name}") });
    };
    let current = records[index].clone();
    match action {
        "repair_path" | "undo_repair" => {
            repair_action(deps, input, action, &mut records, index, &name, &current).await
        }
        "pause" | "resume" => {
            pause_action(deps, action, &mut records, index, &name, &current).await
        }
        "delete" => delete_action(deps, &mut records, index, &name, &current).await,
        "edit" => edit_action(deps, input, widget, &mut records, index, &name, &current).await,
        "run" => run_action(deps, &name, &current).await,
        "log" => log_action(deps, input, &records, &name, &current).await,
        "clear_state" => match super::state::clear_state(&deps.data_dir, &name) {
            Ok(()) => json!({ "ok": true, "cleared": name }),
            Err(error) => json!({ "error": error.to_string() }),
        },
        _ => json!({ "error": format!("unrecognized action: {action}") }),
    }
}

fn list_records(deps: &RoutineJobToolDeps, records: &[RoutineJob]) -> Value {
    let statuses = deps
        .status
        .as_ref()
        .map(|status| status())
        .unwrap_or_default();
    let next: BTreeMap<String, Option<String>> = statuses
        .into_iter()
        .map(|job| (job.name, job.next_run_at))
        .collect();
    let sessions = crate::storage::open_db(&deps.data_dir)
        .ok()
        .map(SessionStore::open)
        .and_then(|store| store.list_sessions().ok())
        .unwrap_or_default();
    let session_by_id: BTreeMap<String, String> = sessions
        .iter()
        .map(|session| (session.id.clone(), session.name.clone()))
        .collect();
    let jobs: Vec<Value> = records
        .iter()
        .map(|record| list_job(record, &next, &session_by_id))
        .collect();
    json!({
        "total": records.len(),
        "profiles": deps.current_profile_names(),
        "sessions": sessions.iter().map(|session| json!({
            "id": session.id,
            "name": session.name,
            "default": session.is_default,
        })).collect::<Vec<_>>(),
        "jobs": jobs,
    })
}

fn list_job(
    record: &RoutineJob,
    next: &BTreeMap<String, Option<String>>,
    session_by_id: &BTreeMap<String, String>,
) -> Value {
    let mut object = serde_json::Map::new();
    object.insert("name".into(), json!(record.name));
    object.insert(
        "title".into(),
        json!(routine_title(&record.name, record.title.as_deref())),
    );
    object.insert(
        "schedule".into(),
        serde_json::to_value(&record.schedule).unwrap_or(Value::Null),
    );
    let next_run = if record.paused {
        Value::Null
    } else {
        next.get(&record.name)
            .cloned()
            .flatten()
            .map(Value::String)
            .unwrap_or(Value::Null)
    };
    object.insert("nextRunAt".into(), next_run);
    object.insert("prompt".into(), json!(record.prompt));
    if let Some(profile) = &record.profile {
        object.insert("profile".into(), json!(profile));
    }
    if let Some(message) = &record.message {
        object.insert("message".into(), json!(message));
    }
    if let Some(view) = &record.view {
        object.insert(
            "widget".into(),
            serde_json::to_value(view).unwrap_or(Value::Null),
        );
    }
    if let Some(context) = &record.context {
        object.insert("context".into(), json!(context));
    }
    object.insert(
        "skills".into(),
        json!(record.skills.clone().unwrap_or_default()),
    );
    object.insert("paused".into(), json!(record.paused));
    if let Some(script) = &record.script {
        object.insert("script".into(), json!(script));
    }
    object.insert("noAgent".into(), json!(record.no_agent == Some(true)));
    if let Some(notifications) = &record.notifications {
        object.insert(
            "notifications".into(),
            serde_json::to_value(notifications).unwrap_or(Value::Null),
        );
    }
    if let Some(session_id) = &record.session_id
        && !record.is_system()
        && !record.is_internal()
    {
        object.insert("sessionId".into(), json!(session_id));
        object.insert(
            "session".into(),
            json!({
                "id": session_id,
                "name": session_by_id.get(session_id).cloned().unwrap_or_else(|| session_id.clone()),
            }),
        );
    }
    object.insert("system".into(), json!(record.is_system()));
    object.insert("internal".into(), json!(record.is_internal()));
    object.insert("createdAt".into(), json!(record.created_at));
    object.insert("updatedAt".into(), json!(record.updated_at));
    if let Some(repairs) = &record.path_repairs
        && let Some(last) = repairs.last()
    {
        object.insert(
            "latestPathRepair".into(),
            serde_json::to_value(last).unwrap_or(Value::Null),
        );
    }
    Value::Object(object)
}

fn skill_deps(deps: &RoutineJobToolDeps) -> RoutineSkillDeps {
    RoutineSkillDeps {
        data_dir: deps.data_dir.clone(),
        skills_dir: deps.skills_dir.clone(),
        read_skill: deps.read_skill.clone(),
        read_config: deps.read_config.clone(),
    }
}

fn resolve_profile_input(deps: &RoutineJobToolDeps, raw: &str) -> Result<Option<String>, String> {
    let profile = raw.trim();
    if profile.is_empty() {
        return Ok(None);
    }
    if let Some(profile_id_for) = &deps.profile_id_for {
        if let Some(id) = profile_id_for(profile) {
            return Ok(Some(id));
        }
        let names = deps.current_profile_names();
        let available = if names.is_empty() {
            "(none)".to_owned()
        } else {
            names.join(", ")
        };
        return Err(format!(
            "unknown model profile \"{profile}\". available: {available}"
        ));
    }
    if deps.profile_names.is_some() || deps.profile_names_fn.is_some() {
        let names = deps.current_profile_names();
        if !names.iter().any(|name| name == profile) {
            let available = if names.is_empty() {
                "(none)".to_owned()
            } else {
                names.join(", ")
            };
            return Err(format!(
                "unknown model profile \"{profile}\". available: {available}"
            ));
        }
    }
    Ok(Some(profile.to_owned()))
}

fn system_rejection(name: &str, verb: &str) -> String {
    system_routine_rejection(name, verb)
}
