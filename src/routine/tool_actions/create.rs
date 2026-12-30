//! Create action for the routine tool.
use serde_json::{Value, json};

use super::super::jobs::{
    preflight_routine_skills, routine_skill_resolver, routine_title, validate_notifications,
};
use super::super::model::{RoutineJob, RoutineJobDef, RoutineView};
use super::super::schedule::Schedule;
use super::super::store::save_routine_jobs;
use super::super::tool_helpers::{assert_prompt_usable, resolve_routine_session};
use super::super::tool_schema::{RoutineJobToolDeps, RoutineToolInput};
use super::{resolve_profile_input, skill_deps};

pub(crate) async fn create_record(
    deps: &RoutineJobToolDeps,
    input: &RoutineToolInput,
    records: &mut Vec<RoutineJob>,
    name: &str,
    title: &str,
    generate: bool,
    widget: Option<RoutineView>,
) -> Value {
    if name.is_empty() {
        return json!({ "error": "missing job name" });
    }
    if generate
        && records
            .iter()
            .any(|record| routine_title(&record.name, record.title.as_deref()) == title)
    {
        return json!({ "error": "A routine with this title already exists. Check list before creating another." });
    }
    if records.iter().any(|record| record.name == name) {
        return json!({ "error": format!("job already exists: {name}") });
    }
    let session_raw = input.session_id.as_deref().unwrap_or("");
    if session_raw.trim().is_empty() {
        return json!({ "ok": false, "error": "missing sessionId: pass a chat session id from sessions" });
    }
    let notifications = input.notifications.clone().flatten();
    if notifications.is_some()
        && input
            .schedule
            .as_ref()
            .is_some_and(|schedule| !matches!(schedule, Schedule::Events))
    {
        return json!({ "ok": false, "error": "A notification routine runs on events, not on a schedule. Remove the schedule." });
    }
    if notifications.is_none() && input.schedule.is_none() {
        return json!({ "error": "missing schedule" });
    }
    if notifications.is_none() && matches!(input.schedule.as_ref(), Some(Schedule::Events)) {
        return json!({ "ok": false, "error": "An event schedule needs notifications." });
    }
    let schedule = if notifications.is_some() {
        Schedule::Events
    } else {
        input.schedule.clone().expect("schedule checked above")
    };
    let no_agent = input.no_agent == Some(true);
    let script = input.script.as_deref().unwrap_or("").trim();
    let has_skills = input
        .skills
        .as_ref()
        .is_some_and(|skills| !skills.is_empty());
    if no_agent && script.is_empty() {
        return json!({ "error": "noAgent requires a script" });
    }
    let prompt = input.prompt.as_deref().unwrap_or("");
    if !no_agent
        && prompt.is_empty()
        && input.message.is_none()
        && widget.is_none()
        && script.is_empty()
        && !has_skills
    {
        return json!({ "error": "missing prompt" });
    }
    let binding = match resolve_routine_session(&deps.data_dir, session_raw) {
        Ok(id) => id,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    let profile_input = input.profile.clone().flatten().unwrap_or_default();
    let profile = match resolve_profile_input(deps, &profile_input) {
        Ok(profile) => profile,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    let notifications = match notifications {
        Some(mut value) => match validate_notifications(&mut value) {
            Ok(()) => Some(value),
            Err(message) => return json!({ "ok": false, "warning": message, "error": message }),
        },
        None => None,
    };
    let definition = RoutineJobDef {
        name: name.to_owned(),
        title: (!title.is_empty()).then(|| title.to_owned()),
        schedule: Some(schedule),
        prompt: prompt.to_owned(),
        message: input.message.clone(),
        view: widget.clone(),
        context: input.context.clone(),
        skills: input.skills.clone(),
        script: (!script.is_empty()).then(|| script.to_owned()),
        no_agent,
        notifications,
        state_max_entries: None,
        internal: false,
        session_id: Some(binding),
        profile: profile.clone(),
        paused: false,
        system: false,
        path_repairs: None,
        created_at: None,
        updated_at: None,
    };
    if let Err(error) = assert_prompt_usable(&definition) {
        return json!({ "ok": false, "warning": error, "error": error });
    }
    let mut definition = match super::super::validate::define_routine_job(definition) {
        Ok(definition) => definition,
        Err(error) => {
            let message = error.to_string();
            return json!({ "ok": false, "warning": message, "error": message });
        }
    };
    let sk = skill_deps(deps);
    let resolver = routine_skill_resolver(&sk);
    let pre = preflight_routine_skills(input.skills.as_deref(), &resolver);
    if !pre.ok {
        return json!({ "ok": false, "blocked": true, "warning": pre.warning });
    }
    let now = deps
        .now
        .as_ref()
        .map(|now| now())
        .unwrap_or_else(super::super::time::now_iso);
    definition.paused = false;
    definition.created_at = now.clone();
    definition.updated_at = now;
    let mut new_records = records.clone();
    new_records.push(definition.clone());
    if let Err(error) = save_routine_jobs(&deps.data_dir, &new_records) {
        return json!({ "ok": false, "error": error.to_string() });
    }
    *records = new_records;
    if let Some(on_change) = &deps.on_change {
        on_change(records.clone());
    }
    let mut job = serde_json::to_value(&definition).unwrap_or(Value::Null);
    if let Some(object) = job.as_object_mut() {
        object.remove("view");
        if let Some(view) = &definition.view {
            object.insert(
                "widget".into(),
                serde_json::to_value(view).unwrap_or(Value::Null),
            );
        }
    }
    json!({ "ok": true, "created": name, "job": job })
}
