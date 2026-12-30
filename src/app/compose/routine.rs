//! Routine composition: model choice helper, agent re-exports and notification job helpers.
mod agent;
mod model;
mod prepare;
pub(super) mod recovery;
mod review;
mod run;
mod run_guard;
mod run_log;
mod waker;

pub use agent::{RoutineAgent, RoutineAgentParts};

use chrono::Local;
use serde_json::Value;

use crate::app::RoutineModelChoice;
use crate::app::routine::without_routine_tools;
use crate::app::turn::select_model;
use crate::config::model_profiles::ModelProfiles;
use crate::routine::{RoutineJob, append_execution, load_routine_jobs};

pub fn routine_model_choice(
    profiles: &ModelProfiles,
    default_profile: &str,
    profile: Option<&str>,
) -> RoutineModelChoice {
    let chosen = select_model(profiles, default_profile, profile);
    RoutineModelChoice {
        model: chosen.model,
        fallback: chosen.fallback,
        model_error: chosen.model_error,
        capabilities: None,
        profile: Some(chosen.profile),
        reasoning: Some(chosen.reasoning),
        fallback_reasoning: Some(chosen.fallback_reasoning),
        context_window_override: chosen.primary_context_window,
        fallback_context_window_override: chosen.fallback_context_window,
    }
}

/// Helper used by the routine tool to expose registered tool names after filtering.
pub fn routine_tool_names(tools: &std::collections::BTreeMap<String, Value>) -> Vec<String> {
    without_routine_tools(tools).keys().cloned().collect()
}

/// Appends a routine execution record for notification intents.
pub fn record_notification_execution(
    data_dir: &std::path::Path,
    job: &RoutineJob,
    started_at: &str,
    outcome: &crate::routine::RoutineRunnerTick,
    scheduled_at: Option<chrono::DateTime<Local>>,
) {
    let _ = append_execution(
        data_dir,
        &crate::routine::RoutineExecution {
            job: job.name.clone(),
            started_at: started_at.to_owned(),
            ended_at: crate::routine::time::now_iso(),
            ok: outcome.ok,
            result: outcome
                .ok
                .then(|| crate::routine::tick_result(outcome).to_owned()),
            summary: outcome.summary.clone(),
            failure_kind: outcome.failure_kind.clone(),
            error: (!outcome.ok && outcome.skip_reason.is_none()).then(|| outcome.message.clone()),
            skip_reason: outcome.skip_reason.clone(),
            next_run_at: None,
            scheduled_at: scheduled_at.map(crate::routine::time::iso_from),
            session_id: job.session_id.clone(),
        },
    );
}

/// Loads jobs and returns true when the named routine still exists and is active.
pub fn job_active(data_dir: &std::path::Path, name: &str, updated_at: &str) -> Option<RoutineJob> {
    load_routine_jobs(data_dir).ok()?.into_iter().find(|job| {
        job.name == name
            && job.updated_at == updated_at
            && !job.paused
            && job.notifications.is_some()
    })
}
