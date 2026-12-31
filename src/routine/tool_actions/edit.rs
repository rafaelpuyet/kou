//! Pause, resume, delete and edit actions for the routine tool.
use serde_json::{Map, Value, json};

use super::super::jobs::{
    job_def_from_job, preflight_routine_skills, routine_skill_resolver, routine_title,
};
use super::super::model::{RoutineJob, RoutineView};
use super::super::schedule::Schedule;
use super::super::store::save_routine_jobs;
use super::super::title::one_line;
use super::super::tool_helpers::{assert_prompt_usable, resolve_routine_session};
use super::super::tool_schema::{RoutineJobToolDeps, RoutineToolInput};
use super::{resolve_profile_input, skill_deps, system_rejection};

pub(crate) async fn pause_action(
    deps: &RoutineJobToolDeps,
    action: &str,
    records: &mut [RoutineJob],
    index: usize,
    name: &str,
    current: &RoutineJob,
) -> Value {
    let verb = if action == "pause" {
        "paused"
    } else {
        "resumed"
    };
    if current.is_system() {
        return json!({ "ok": false, "error": system_rejection(name, verb) });
    }
    records[index].paused = action == "pause";
    records[index].updated_at = super::super::time::now_iso();
    if let Err(error) = save_routine_jobs(&deps.data_dir, records) {
        return json!({ "error": error.to_string() });
    }
    if let Some(on_change) = &deps.on_change {
        on_change(records.to_vec());
    }
    let mut value = Map::new();
    value.insert("ok".into(), json!(true));
    value.insert(verb.into(), json!(name));
    value.insert(
        "title".into(),
        json!(routine_title(name, current.title.as_deref())),
    );
    Value::Object(value)
}

pub(crate) async fn delete_action(
    deps: &RoutineJobToolDeps,
    records: &mut Vec<RoutineJob>,
    index: usize,
    name: &str,
    current: &RoutineJob,
) -> Value {
    if current.is_system() {
        return json!({ "ok": false, "error": system_rejection(name, "deleted") });
    }
    records.remove(index);
    if let Err(error) = save_routine_jobs(&deps.data_dir, records) {
        return json!({ "error": error.to_string() });
    }
    let _ = super::super::state::delete_state(&deps.data_dir, name);
    if let Some(on_change) = &deps.on_change {
        on_change(records.clone());
    }
    json!({ "ok": true, "deleted": name, "title": routine_title(name, current.title.as_deref()) })
}

pub(crate) async fn edit_action(
    deps: &RoutineJobToolDeps,
    input: &RoutineToolInput,
    widget: Option<RoutineView>,
    records: &mut [RoutineJob],
    index: usize,
    name: &str,
    current: &RoutineJob,
) -> Value {
    if current.is_system() {
        return json!({ "ok": false, "error": system_rejection(name, "edited") });
    }
    let mut next = current.clone();
    if let Some(title) = &input.title {
        let title = one_line(title);
        if !title.is_empty() {
            next.title = Some(title);
        }
    }
    if let Some(prompt) = &input.prompt {
        next.prompt = prompt.trim().to_owned();
    }
    if let Some(message) = &input.message {
        next.message = Some(message.clone());
        if widget.is_none() {
            next.view = None;
        }
    }
    if let Some(view) = &widget {
        next.view = Some(view.clone());
        if input.message.is_none() {
            next.message = None;
        }
    }
    if let Some(session_id) = &input.session_id {
        match resolve_routine_session(&deps.data_dir, session_id) {
            Ok(id) => next.session_id = Some(id),
            Err(error) => return json!({ "ok": false, "error": error }),
        }
    }
    if let Some(profile) = &input.profile {
        let raw = profile.as_deref().unwrap_or("").trim();
        if raw.is_empty() {
            next.profile = None;
        } else {
            match resolve_profile_input(deps, raw) {
                Ok(Some(id)) => next.profile = Some(id),
                Ok(None) => next.profile = None,
                Err(error) => return json!({ "ok": false, "error": error }),
            }
        }
    }
    if let Some(context) = &input.context {
        let trimmed = context.trim();
        next.context = (!trimmed.is_empty()).then(|| trimmed.to_owned());
    }
    if let Some(schedule) = &input.schedule {
        next.schedule = schedule.clone();
    }
    if let Some(skills) = &input.skills {
        let sk = skill_deps(deps);
        let resolver = routine_skill_resolver(&sk);
        let pre = preflight_routine_skills(Some(skills.as_slice()), &resolver);
        if !pre.ok {
            return json!({ "ok": false, "blocked": true, "warning": pre.warning });
        }
        next.skills = Some(skills.clone());
    }
    if let Some(script) = &input.script {
        let trimmed = script.trim();
        next.script = (!trimmed.is_empty()).then(|| trimmed.to_owned());
    }
    if let Some(no_agent) = input.no_agent {
        next.no_agent = no_agent.then_some(true);
    }
    if let Some(paused) = input.paused {
        next.paused = paused;
    }
    if let Some(notifications) = &input.notifications {
        next.notifications = notifications.clone();
    }
    if next.notifications.is_some() {
        if input
            .schedule
            .as_ref()
            .is_some_and(|schedule| !matches!(schedule, Schedule::Events))
        {
            return json!({ "ok": false, "error": "A notification routine runs on events, not on a schedule." });
        }
        next.schedule = Schedule::Events;
    } else if matches!(next.schedule, Schedule::Events) {
        return json!({ "ok": false, "error": "Give the routine a schedule or notifications." });
    }
    let mut checked = match super::super::validate::define_routine_job(job_def_from_job(&next)) {
        Ok(checked) => checked,
        Err(error) => {
            let message = error.to_string();
            return json!({ "ok": false, "warning": message, "error": message });
        }
    };
    if let Err(message) = assert_prompt_usable(&job_def_from_job(&checked)) {
        return json!({ "ok": false, "warning": message, "error": message });
    }
    checked.created_at = current.created_at.clone();
    checked.updated_at = super::super::time::now_iso();
    records[index] = checked.clone();
    if let Err(error) = save_routine_jobs(&deps.data_dir, records) {
        return json!({ "error": error.to_string() });
    }
    if let Some(on_change) = &deps.on_change {
        on_change(records.to_vec());
    }
    json!({ "ok": true, "edited": name, "title": routine_title(name, checked.title.as_deref()) })
}
