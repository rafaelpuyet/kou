use serde_json::Value;

use super::RoutineError;
use super::defaults::{DREAMING_NAME, DREAMING_PROMPT, JOURNAL_CLOSE_NAME};
use super::model::{
    RoutineJob, RoutineJobDef, RoutineNotifications, RoutinePathRepair, RoutineView,
};
use super::schedule::Schedule;
use super::state::ABSOLUTE_MAX_ENTRIES;
use super::validate::{define_routine_job, path_repairs_valid};

const EPOCH_FALLBACK: &str = "1970-01-01T00:00:00.000Z";

fn read_path_repairs(value: Option<&Value>) -> Option<Vec<RoutinePathRepair>> {
    let value = value?;
    let repairs: Vec<RoutinePathRepair> = serde_json::from_value(value.clone()).ok()?;
    path_repairs_valid(&repairs).then_some(repairs)
}

pub(crate) fn normalize_record(value: &Value, now: &str) -> Result<RoutineJob, String> {
    let Some(object) = value.as_object() else {
        return Err("corrupted job: not an object".to_owned());
    };
    let internal = object.get("internal").and_then(Value::as_bool) == Some(true);
    let system = object.get("system").and_then(Value::as_bool) == Some(true);
    let raw_name = match object.get("name") {
        Some(Value::String(name)) => name.clone(),
        _ => return Err("corrupted job: missing name/prompt/schedule".to_owned()),
    };
    let factory_dreaming = system && !internal && raw_name == DREAMING_NAME;
    let view_object = matches!(object.get("view"), Some(Value::Object(_)));
    let has_payload = internal
        || factory_dreaming
        || matches!(object.get("prompt"), Some(Value::String(_)))
        || matches!(object.get("message"), Some(Value::String(_)))
        || view_object
        || matches!(object.get("script"), Some(Value::String(_)))
        || object
            .get("skills")
            .and_then(Value::as_array)
            .is_some_and(|skills| !skills.is_empty());
    if !has_payload {
        return Err("corrupted job: missing name/prompt/schedule".to_owned());
    }
    let schedule_value = match object.get("schedule") {
        Some(value @ Value::Object(_)) => value,
        _ => return Err("corrupted job: missing name/prompt/schedule".to_owned()),
    };
    let raw_schedule: Schedule = serde_json::from_value(schedule_value.clone())
        .map_err(|error| format!("invalid schedule: {error}"))?;
    let old_dreaming_clock =
        factory_dreaming && matches!(raw_schedule, Schedule::Daily { hour: 4, minute: 0 });
    let schedule = if (system && internal && raw_name == JOURNAL_CLOSE_NAME) || old_dreaming_clock {
        Schedule::Daily {
            hour: 3,
            minute: 50,
        }
    } else {
        raw_schedule
    };
    let prompt = if factory_dreaming {
        DREAMING_PROMPT.to_owned()
    } else {
        match object.get("prompt") {
            Some(Value::String(prompt)) => prompt.clone(),
            _ => String::new(),
        }
    };
    let mut def = RoutineJobDef {
        name: raw_name,
        schedule: Some(schedule),
        prompt,
        ..RoutineJobDef::default()
    };
    if let Some(Value::String(title)) = object.get("title") {
        let title = title.trim();
        if !title.is_empty() {
            def.title = Some(title.to_owned());
        }
    }
    if let Some(Value::String(message)) = object.get("message") {
        def.message = Some(message.clone());
    }
    if view_object && !system && !internal {
        let raw_view = object
            .get("view")
            .ok_or_else(|| "corrupted job: missing view".to_owned())?;
        let view: RoutineView = serde_json::from_value(raw_view.clone())
            .map_err(|error| format!("invalid widget: {error}"))?;
        def.view = Some(view);
    }
    if let Some(Value::String(context)) = object.get("context")
        && !context.trim().is_empty()
    {
        def.context = Some(context.clone());
    }
    if let Some(Value::Array(_)) = object.get("skills") {
        let raw_skills = object
            .get("skills")
            .ok_or_else(|| "corrupted job: missing skills".to_owned())?;
        let skills: Vec<String> = serde_json::from_value(raw_skills.clone())
            .map_err(|error| format!("invalid skills: {error}"))?;
        def.skills = Some(skills);
    }
    if let Some(Value::String(script)) = object.get("script") {
        def.script = Some(script.clone());
    }
    if object.get("noAgent").and_then(Value::as_bool) == Some(true) {
        def.no_agent = true;
    }
    if let Some(raw_notifications) = object.get("notifications")
        && !raw_notifications.is_null()
    {
        let notifications: RoutineNotifications = serde_json::from_value(raw_notifications.clone())
            .map_err(|error| format!("invalid notifications: {error}"))?;
        def.notifications = Some(notifications);
    }
    if let Some(Value::String(session_id)) = object.get("sessionId")
        && !session_id.trim().is_empty()
        && !system
        && !internal
    {
        def.session_id = Some(session_id.clone());
    }
    if let Some(Value::String(profile)) = object.get("profile") {
        let profile = profile.trim();
        if crate::config::model_profiles::is_valid_model_profile_id(profile) {
            def.profile = Some(profile.to_owned());
        }
    }
    if internal {
        def.internal = true;
    }
    let mut base = define_routine_job(def).map_err(|error| error.to_string())?;
    if let Some(raw_max) = object.get("stateMaxEntries").and_then(Value::as_f64)
        && raw_max.is_finite()
        && raw_max > 0.0
    {
        base.state_max_entries = Some((raw_max.floor() as i64).min(ABSOLUTE_MAX_ENTRIES));
    }
    let paused = object.get("paused").and_then(Value::as_bool) == Some(true);
    let stored_created = object.get("createdAt").and_then(Value::as_str);
    let stored_updated = object.get("updatedAt").and_then(Value::as_str);
    let fallback = if matches!(base.schedule, Schedule::Once { .. }) {
        stored_created
            .or(stored_updated)
            .unwrap_or(EPOCH_FALLBACK)
            .to_owned()
    } else {
        now.to_owned()
    };
    let created_at = stored_created
        .map(str::to_owned)
        .unwrap_or_else(|| fallback.clone());
    let updated_at = stored_updated.map(str::to_owned).unwrap_or(fallback);
    base.paused = paused;
    base.system = system.then_some(true);
    base.path_repairs = read_path_repairs(object.get("pathRepairs"));
    base.created_at = created_at;
    base.updated_at = updated_at;
    Ok(base)
}

pub(crate) fn parse_jobs_json(
    raw: &str,
    migrating: bool,
    now: &str,
) -> Result<Vec<RoutineJob>, RoutineError> {
    let data: Value = serde_json::from_str(raw)
        .map_err(|_| RoutineError::Corrupt("jobs.json corrupted: invalid JSON".to_owned()))?;
    let list: Vec<&Value> = match &data {
        Value::Array(items) => items.iter().collect(),
        Value::Object(map) => map.values().collect(),
        _ => {
            return Err(RoutineError::Corrupt(
                "jobs.json corrupted: expected array or map".to_owned(),
            ));
        }
    };
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for item in list {
        let Ok(mut record) = normalize_record(item, now) else {
            continue;
        };
        if record.is_system() && !migrating {
            record.paused = false;
        }
        if record.name.is_empty() || !seen.insert(record.name.clone()) {
            continue;
        }
        out.push(record);
    }
    Ok(out)
}
