//! Routine listing and profile assignment over the real `<dataDir>/cron/jobs.json` store.
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use chrono::{Local, SecondsFormat, Utc};
use kou_protocol::{Routine, RoutineTitleCode, RoutinesResponse, SetRoutineProfileRequest};

use super::http;
use super::router::{GatewayState, is_authorized};
use crate::config::{model_profiles::ModelProfile, parse_tolerant, read_config_file};
use crate::routine::{RoutineJob, describe_schedule, load_routine_jobs, save_routine_jobs};

fn can_choose_profile(job: &RoutineJob) -> bool {
    job.system != Some(true)
        && job.message.is_none()
        && job.view.is_none()
        && job.no_agent != Some(true)
        && job
            .notifications
            .as_ref()
            .and_then(|notifications| notifications.target.as_deref())
            != Some("session")
}

fn is_notice_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes[2] == b'-'
        && bytes[5] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| matches!(index, 2 | 5) || byte.is_ascii_digit())
}

fn title_code(job: &RoutineJob) -> Option<RoutineTitleCode> {
    if job
        .title
        .as_deref()
        .map(str::trim)
        .is_some_and(|title| !title.is_empty())
    {
        return None;
    }
    let name = job.name.as_str();
    if let Some(rest) = name.strip_prefix("dreaming-morning-")
        && is_notice_date(rest)
    {
        return Some(RoutineTitleCode::MorningBriefing);
    }
    if let Some(rest) = name.strip_prefix("dreaming-urgent-")
        && is_notice_date(rest)
    {
        return Some(RoutineTitleCode::UrgentNotice);
    }
    match name {
        "dreaming" => Some(RoutineTitleCode::Dreaming),
        "journal-close" => Some(RoutineTitleCode::JournalClose),
        "todo_followup" => Some(RoutineTitleCode::TodoReview),
        _ => None,
    }
}

fn routine_name(job: &RoutineJob) -> String {
    if let Some(title) = job
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
    {
        return title.to_owned();
    }
    if let Some(rest) = job.name.strip_prefix("dreaming-morning-")
        && is_notice_date(rest)
    {
        return "Morning briefing".to_owned();
    }
    if let Some(rest) = job.name.strip_prefix("dreaming-urgent-")
        && is_notice_date(rest)
    {
        return "Urgent notice".to_owned();
    }
    let words = job.name.replace(['_', '-'], " ");
    let words = words.trim();
    let mut chars = words.chars();
    match chars.next() {
        Some(first) => format!(
            "{}{}",
            first.to_uppercase().collect::<String>(),
            chars.as_str()
        ),
        None => String::new(),
    }
}

fn routine_view(job: &RoutineJob) -> Routine {
    let next = if job.paused {
        None
    } else {
        job.next_run(Local::now()).ok().flatten().map(|at| {
            at.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        })
    };
    let prompt = job.prompt.trim();
    Routine {
        id: Some(job.name.clone()),
        name: routine_name(job),
        title_code: title_code(job),
        schedule: describe_schedule(&job.schedule),
        next,
        paused: job.paused,
        system: job.system == Some(true),
        session_id: job
            .session_id
            .clone()
            .filter(|id| job.system != Some(true) && !id.is_empty()),
        prompt: (!prompt.is_empty()).then(|| prompt.to_owned()),
        model_profile: can_choose_profile(job).then(|| job.profile.clone().unwrap_or_default()),
    }
}

fn routines_response(jobs: &[RoutineJob]) -> RoutinesResponse {
    RoutinesResponse {
        routines: jobs.iter().map(routine_view).collect(),
    }
}

fn load_response(state: &GatewayState) -> Result<RoutinesResponse, Response> {
    let Some(data_dir) = &state.data_dir else {
        return Ok(RoutinesResponse {
            routines: Vec::new(),
        });
    };
    load_routine_jobs(data_dir)
        .map(|jobs| routines_response(&jobs))
        .map_err(|error| http::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
}

pub async fn list(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    match load_response(&state) {
        Ok(response) => http::json(StatusCode::OK, response),
        Err(response) => response,
    }
}

fn profile_map(state: &GatewayState) -> Option<crate::config::model_profiles::ModelProfiles> {
    if let Some(cwd) = &state.cwd
        && let Ok(raw) = read_config_file(&cwd.join(crate::config::CONFIG_FILE))
        && !raw.is_empty()
    {
        return Some(parse_tolerant(&raw).model_profiles);
    }
    if state.model_profiles.is_empty() {
        return None;
    }
    Some(
        state
            .model_profiles
            .iter()
            .map(|id| {
                (
                    id.clone(),
                    ModelProfile {
                        name: id.clone(),
                        primary: crate::config::model_profiles::empty_target(),
                        fallback: None,
                    },
                )
            })
            .collect(),
    )
}

fn resolve_profile(
    profiles: Option<&crate::config::model_profiles::ModelProfiles>,
    input: &str,
) -> Option<String> {
    let wanted = input.trim();
    if wanted.is_empty() || profiles.is_none() {
        return Some(wanted.to_owned());
    }
    let profiles = profiles?;
    if profiles.contains_key(wanted) {
        return Some(wanted.to_owned());
    }
    let lower = wanted.to_lowercase();
    profiles
        .iter()
        .find(|(_, profile)| profile.name.to_lowercase() == lower)
        .map(|(id, _)| id.clone())
}

pub async fn set_profile(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(data_dir) = &state.data_dir else {
        return http::error(StatusCode::NOT_FOUND, "not available on this instance");
    };
    let request: SetRoutineProfileRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let profiles = profile_map(&state);
    let Some(profile) = resolve_profile(profiles.as_ref(), &request.profile) else {
        return http::error(StatusCode::BAD_REQUEST, "unknown_model_profile");
    };
    let mut jobs = match load_routine_jobs(data_dir) {
        Ok(jobs) => jobs,
        Err(error) => return http::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let id = request.id.trim();
    let Some(job) = jobs
        .iter_mut()
        .find(|job| job.name == id && can_choose_profile(job))
    else {
        return http::error(StatusCode::NOT_FOUND, "routine_not_found");
    };
    let next_profile = (!profile.is_empty()).then_some(profile);
    if job.profile != next_profile {
        job.profile = next_profile;
        job.updated_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        if let Err(error) = save_routine_jobs(data_dir, &jobs) {
            return http::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
    }
    http::json(StatusCode::OK, routines_response(&jobs))
}
