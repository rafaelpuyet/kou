mod execute;
use execute::ManualRun;

use chrono::Utc;
use serde::Serialize;

use super::RoutineError;
use super::executions::{RoutineExecution, append_execution};
use super::jobs::{effective_routine_profile, routine_session_destination};
use super::jobs_types::RoutineSkillDeps;
use super::model::RoutineJob;
use super::sessions::{
    RoutineSession, active_routine_session, begin_routine_session, end_manual_routine,
    start_manual_routine,
};
use super::tool_schema::RoutineJobToolDeps;

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManualRoutineRunResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skip_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub silent: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
}

impl ManualRoutineRunResult {
    fn error(message: impl Into<String>) -> Self {
        ManualRoutineRunResult {
            ok: false,
            error: Some(message.into()),
            ..ManualRoutineRunResult::default()
        }
    }
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn skill_deps(deps: &RoutineJobToolDeps) -> RoutineSkillDeps {
    RoutineSkillDeps {
        data_dir: deps.data_dir.clone(),
        skills_dir: deps.skills_dir.clone(),
        read_skill: deps.read_skill.clone(),
        read_config: deps.read_config.clone(),
    }
}

pub async fn run_manual_routine(
    deps: &RoutineJobToolDeps,
    current: RoutineJob,
    resume: Option<RoutineSession>,
) -> Result<ManualRoutineRunResult, RoutineError> {
    let name = current.name.trim().to_owned();
    let started_at = now_iso();
    let destination = routine_session_destination(&deps.data_dir, current.session_id.as_deref());
    let profile = effective_routine_profile(&deps.data_dir, &current);
    let model_error = if current.no_agent == Some(true) {
        None
    } else {
        deps.get_model_error
            .as_ref()
            .and_then(|resolve| resolve(profile.as_deref()))
    };
    if let Some(model_error) = model_error {
        let skip_reason = format!("{name} did not run: {model_error}");
        append_execution(
            &deps.data_dir,
            &RoutineExecution {
                job: name.clone(),
                started_at: started_at.clone(),
                ended_at: now_iso(),
                ok: false,
                result: None,
                summary: None,
                failure_kind: None,
                error: None,
                skip_reason: Some(skip_reason.clone()),
                next_run_at: None,
                scheduled_at: None,
                session_id: Some(destination),
            },
        )?;
        return Ok(ManualRoutineRunResult {
            ok: false,
            skipped: Some(true),
            skip_reason: Some(skip_reason),
            ..ManualRoutineRunResult::default()
        });
    }
    if resume.is_none()
        && deps.recover_sessions
        && active_routine_session(&deps.data_dir, &name)?.is_some()
    {
        return Ok(ManualRoutineRunResult::error(format!(
            "\"{name}\" already has a running or interrupted session."
        )));
    }
    if deps.recover_sessions && !start_manual_routine(&deps.data_dir, &name) {
        return Ok(ManualRoutineRunResult::error(format!(
            "\"{name}\" is already running."
        )));
    }
    let result = async {
        let session = match resume {
            Some(session) => Some(session),
            None if deps.recover_sessions => Some(begin_routine_session(
                &deps.data_dir,
                &name,
                Some(current.clone()),
                "manual",
                None,
            )?),
            None => None,
        };
        let run = ManualRun {
            deps,
            current: &current,
            name: name.clone(),
            destination,
            profile,
            session,
        };
        run.run(&started_at).await
    }
    .await;
    if deps.recover_sessions {
        end_manual_routine(&deps.data_dir, &name);
    }
    result
}

pub fn preview_message_result(current: &RoutineJob) -> ManualRoutineRunResult {
    if let Some(message) = &current.message {
        return ManualRoutineRunResult {
            ok: true,
            executed: Some(current.name.clone()),
            output: Some(message.clone()),
            message: Some("scheduled message preview".into()),
            ..ManualRoutineRunResult::default()
        };
    }
    if let Some(view) = &current.view {
        return ManualRoutineRunResult {
            ok: true,
            executed: Some(current.name.clone()),
            output: Some(view.title.clone()),
            message: Some("scheduled widget preview".into()),
            ..ManualRoutineRunResult::default()
        };
    }
    ManualRoutineRunResult::default()
}
