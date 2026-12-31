//! Helpers shared by the runner and tool: model fallback, failure notices, session recovery.
use std::path::Path;

use kou_protocol::TurnErrorAction;

use super::RoutineError;
use super::model::RoutineJob;
use super::runner_types::RoutineRunnerDeps;
use super::sessions::{
    NotificationMarker, RoutinePhase, RoutineSession, active_routine_session, notification_session,
    save_routine_session,
};
use super::store::routine_job_version;
use crate::gateway::push::turn_error::{TurnErrorInfo, classify_turn_error_text};

pub fn get_main_model(deps: &RoutineRunnerDeps) -> String {
    deps.main_model.as_deref().unwrap_or("").trim().to_owned()
}

/// A routine cannot be retried from its error: only the model choice is offered.
pub fn routine_failure(message: &str) -> TurnErrorInfo {
    let mut error = classify_turn_error_text(message);
    error.retryable = false;
    error
        .actions
        .retain(|action| *action == TurnErrorAction::Model);
    error
}

pub fn recoverable_routine_session(
    data_dir: &Path,
    job: &RoutineJob,
    notification: Option<&NotificationMarker>,
) -> Result<Option<RoutineSession>, RoutineError> {
    if job.name.is_empty() {
        return Ok(None);
    }
    let prior = match notification {
        Some(marker) => notification_session(data_dir, &job.name, marker)?,
        None => active_routine_session(data_dir, &job.name)?,
    };
    let Some(prior) = prior else {
        return Ok(None);
    };
    if prior.phase == RoutinePhase::Complete {
        return Ok(None);
    }
    if !job.is_system()
        && let Some(previous) = &prior.definition
        && routine_job_version(previous) != routine_job_version(job)
    {
        let mut complete = prior;
        complete.phase = RoutinePhase::Complete;
        save_routine_session(data_dir, &complete)?;
        return Ok(None);
    }
    Ok(Some(prior))
}
