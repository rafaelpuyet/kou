//! Boot recovery of routines: finished one-shots leave the plan and interrupted runs continue.
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;

use chrono::Local;
use tokio::task::JoinSet;

use crate::llm::stream::Transport;
use crate::routine::one_shot::{awaiting_history, pending_one_shots, recover_one_shots};
use crate::routine::scheduler::RunFuture;
use crate::routine::{
    RoutineJob, RoutinePhase, RoutineScheduler, RoutineSession, Schedule, delete_routine_job,
    latest_routine_session, list_active_routine_sessions, load_routine_jobs, prune_script_failures,
    record_routine_turn, recoverable_routine_session, routine_job_version,
    routine_session_destination, run_manual_routine, save_routine_session,
};

use super::agent::RoutineAgent;

/// A one-shot that finished right before the stop is retired instead of running again.
pub(crate) fn settle_one_shots(data_dir: &Path) -> Vec<RoutineJob> {
    let records = load_routine_jobs(data_dir).unwrap_or_default();
    let pending = pending_one_shots(data_dir).unwrap_or_default();
    if !pending.is_empty()
        && let Err(error) = recover_one_shots(data_dir, &records)
    {
        crate::log_warn!("[routine] one-shot history recovery pending: {error}");
    }
    for job in &records {
        if awaiting_history(&pending, job) || !matches!(job.schedule, Schedule::Once { .. }) {
            continue;
        }
        let Ok(Some(last)) = latest_routine_session(data_dir, &job.name, false) else {
            continue;
        };
        if let Some(version) = finished_version(&last) {
            let _ = delete_routine_job(data_dir, &job.name, &version);
        }
    }
    load_routine_jobs(data_dir).unwrap_or_default()
}

fn finished_version(last: &RoutineSession) -> Option<String> {
    if last.phase != RoutinePhase::Complete || last.origin.as_deref() == Some("manual") {
        return None;
    }
    let failed = last
        .report
        .as_ref()
        .is_some_and(|report| report.status.as_deref() == Some("failed"));
    if failed && last.model_failures.unwrap_or(0) < 3 {
        return None;
    }
    last.definition.as_ref().map(routine_job_version)
}

pub(crate) fn plannable(data_dir: &Path, records: Vec<RoutineJob>) -> Vec<RoutineJob> {
    let names: Vec<String> = records.iter().map(|job| job.name.clone()).collect();
    let _ = prune_script_failures(data_dir, &names);
    let pending = pending_one_shots(data_dir).unwrap_or_default();
    records
        .into_iter()
        .filter(|job| !awaiting_history(&pending, job))
        .collect()
}

pub(crate) fn resume_scheduled(
    data_dir: &Path,
    scheduler: &mut RoutineScheduler,
    records: &[RoutineJob],
) -> Vec<RunFuture> {
    let planned = planned_names(scheduler);
    records
        .iter()
        .filter(|job| planned.contains(&job.name))
        .filter_map(|job| {
            let pending = recoverable_routine_session(data_dir, job, None).ok()??;
            let manual = pending.origin.as_deref() == Some("manual");
            scheduler.begin_run(&job.name, manual, Local::now()).ok()?
        })
        .collect()
}

fn planned_names(scheduler: &RoutineScheduler) -> BTreeSet<String> {
    scheduler
        .list_status()
        .into_iter()
        .map(|status| status.name)
        .collect()
}

/// Manual runs of paused or deleted routines, which the schedule no longer covers.
pub(crate) fn resume_manual<T: Transport + Clone + 'static>(
    agent: &Arc<RoutineAgent<T>>,
    scheduler: &RoutineScheduler,
    records: &[RoutineJob],
    runs: &mut JoinSet<()>,
) {
    let planned = planned_names(scheduler);
    for session in list_active_routine_sessions(&agent.data_dir).unwrap_or_default() {
        if session.origin.as_deref() != Some("manual") || planned.contains(&session.job) {
            continue;
        }
        let current = records
            .iter()
            .find(|job| job.name == session.job)
            .or(session.definition.as_ref())
            .filter(|job| {
                job.notifications.is_none()
                    && !job.is_internal()
                    && job.message.is_none()
                    && job.view.is_none()
            })
            .cloned();
        let Some(current) = current else {
            let closed = RoutineSession {
                phase: RoutinePhase::Complete,
                ..session
            };
            let _ = save_routine_session(&agent.data_dir, &closed);
            continue;
        };
        let agent = agent.clone();
        runs.spawn(async move { finish_manual(&agent, current, session).await });
    }
}

async fn finish_manual<T: Transport + Clone + 'static>(
    agent: &Arc<RoutineAgent<T>>,
    current: RoutineJob,
    session: RoutineSession,
) {
    let name = session.job.clone();
    let destination = routine_session_destination(&agent.data_dir, current.session_id.as_deref());
    match run_manual_routine(&agent.routine_tool_deps(None), current, Some(session)).await {
        Ok(result) if result.ok => {
            if let Some(output) = result.output.filter(|output| !output.trim().is_empty()) {
                let content = format!(
                    "[routine:{name} @ {}] Recovered manual result: {output}",
                    crate::routine::time::now_iso()
                );
                record_routine_turn(&agent.data_dir, &destination, &content, "routine");
            }
        }
        Ok(_) => {}
        Err(error) => crate::log_warn!("[routine] manual recovery failed: {error}"),
    }
}
