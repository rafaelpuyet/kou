//! Routine defaults and the agenda shown to clients and routine tools.
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::routine::{
    RoutineError, RoutineJob, RoutineScheduler, can_choose_routine_profile,
    default_routine_records, describe_schedule, load_routine_jobs, routine_title,
    routine_title_code,
};

/// Default jobs seeded on a clean installation (dreaming and journal close).
pub fn default_routine_jobs(now: &str) -> Vec<RoutineJob> {
    default_routine_records(now)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineAgendaItem {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title_code: Option<String>,
    pub schedule: String,
    pub next: Value,
    pub paused: bool,
    pub system: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_interval_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
}

/// Builds the schedule overview resolved against the live scheduler statuses.
pub fn routine_agenda(
    data_dir: &Path,
    registry: &RoutineScheduler,
) -> Result<Vec<RoutineAgendaItem>, RoutineError> {
    let jobs = load_routine_jobs(data_dir)?;
    let statuses = registry.list_status();
    let mut items = Vec::with_capacity(jobs.len());
    for job in jobs {
        let id = job.name.clone();
        let matching = statuses.iter().find(|status| status.name == id);
        let next = if job.paused {
            Value::Null
        } else {
            matching
                .and_then(|status| status.next_run_at.clone())
                .map(Value::String)
                .unwrap_or(Value::Null)
        };
        let title_code = routine_title_code(&job.name, job.title.as_deref()).map(str::to_owned);
        let schedule = describe_schedule(&job.schedule);
        let prompt = job.prompt.trim();
        items.push(RoutineAgendaItem {
            name: routine_title(&job.name, job.title.as_deref()),
            id,
            title_code,
            schedule,
            next,
            paused: job.paused,
            system: job.is_system(),
            event_interval_ms: job.notifications.as_ref().map(|config| config.interval_ms),
            session_id: (!job.is_system()).then(|| job.session_id.clone()).flatten(),
            model_profile: can_choose_routine_profile(&job)
                .then(|| job.profile.clone().unwrap_or_default()),
            prompt: (!prompt.is_empty()).then(|| prompt.to_owned()),
        });
    }
    Ok(items)
}
