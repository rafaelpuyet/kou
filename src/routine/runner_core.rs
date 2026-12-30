//! Full routine execution: message/view, script, noAgent, hybrid and model runs.
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use chrono::Local;

use super::RoutineError;
use super::defaults::DREAMING_NAME;
use super::jobs::{effective_routine_profile, routine_session_destination};
use super::model::RoutineJob;
use super::runner_helpers::{get_main_model, recoverable_routine_session};
use super::runner_state::RunState;
use super::runner_types::{RoutineExecuteOptions, RoutineRunnerDeps, RoutineRunnerTick};
use super::script_failure::close_script_failure;
use super::script_runner::{
    ScriptRunOptions, authorized_script_runner, default_script_runner, parse_wake_gate,
    script_failure_text,
};
use super::sessions::{RoutinePhase, begin_routine_session};
use super::time::{iso_from, parse_iso_millis};

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into())
}

pub fn tick_result(tick: &RoutineRunnerTick) -> &'static str {
    if tick.model_skipped {
        "model_skipped"
    } else if tick.queued {
        "queued"
    } else if tick.delivered {
        "delivered"
    } else {
        "silent"
    }
}

pub async fn run_routine_tick(
    job: RoutineJob,
    deps: &RoutineRunnerDeps,
    opts: Option<RoutineExecuteOptions>,
) -> Result<RoutineRunnerTick, RoutineError> {
    let started_at = Local::now();
    let opts = opts.unwrap_or_default();
    let name = job.name.clone();
    let persist = deps.recover_sessions && !name.is_empty();
    let prior = if persist {
        recoverable_routine_session(&deps.data_dir, &job, opts.notification.as_ref())?
    } else {
        None
    };
    let dreaming = job.is_system() && name == DREAMING_NAME;
    let heading = format!("## Routine run\nName: {}\n", json_string(&name));
    let upgrade_dreaming = dreaming
        && prior.as_ref().is_some_and(|session| {
            session
                .definition
                .as_ref()
                .is_some_and(|definition| definition.prompt != job.prompt)
                || session
                    .user_message
                    .as_ref()
                    .is_some_and(|message| !message.starts_with(&heading))
        });
    let job = if !upgrade_dreaming
        && let Some(definition) = prior
            .as_ref()
            .and_then(|session| session.definition.clone())
    {
        definition
    } else {
        job
    };
    let destination = routine_session_destination(&deps.data_dir, job.session_id.as_deref());
    let manual = prior.as_ref().and_then(|session| session.origin.as_deref()) == Some("manual");
    let mut session = match prior.as_ref() {
        Some(prior) => Some(prior.clone()),
        None if persist => Some(begin_routine_session(
            &deps.data_dir,
            &name,
            Some(job.clone()),
            "scheduled",
            opts.notification.clone(),
        )?),
        None => None,
    };
    if let Some(session) = &mut session
        && session.scheduled_at.is_none()
        && let Some(scheduled) = opts.scheduled_at
    {
        session.scheduled_at = Some(iso_from(scheduled));
    }
    let mut state = RunState {
        deps,
        job,
        name,
        destination,
        session,
        manual,
        dreaming,
        notification_case: opts.notification_case.clone(),
        scheduled_at: opts.scheduled_at,
        notification: opts.notification.clone(),
    };
    state.save()?;
    if let Some(prior) = &prior
        && prior.phase == RoutinePhase::Output
        && let Some(output) = &prior.output
    {
        let mut resent = if let Some(view) = state.job.view.clone() {
            state.deliver(view.title.clone(), None, Some(view)).await?
        } else {
            state.deliver(output.clone(), None, None).await?
        };
        if let Some(scheduled) = prior
            .scheduled_at
            .as_deref()
            .and_then(parse_iso_millis)
            .and_then(super::registry_catchup::local_from_millis)
        {
            resent.scheduled_at = Some(scheduled);
        }
        return Ok(resent);
    }
    let uncertain_script = prior
        .as_ref()
        .is_some_and(|session| session.phase == RoutinePhase::ScriptRunning);
    let uncertain_delivery = prior
        .as_ref()
        .is_some_and(|session| session.phase == RoutinePhase::Delivering);
    if state.job.message.is_some() || state.job.view.is_some() {
        if uncertain_delivery {
            let detail = format!(
                "{} delivery could not be confirmed after interruption",
                state.name
            );
            state.report_error(&detail);
            let result = state.fail(detail, "runtime").await?;
            state.complete()?;
            return Ok(result);
        }
        let body = state
            .job
            .view
            .as_ref()
            .map(|view| view.title.clone())
            .or_else(|| state.job.message.clone())
            .unwrap_or_default();
        if let Some(session) = &mut state.session {
            session.output = Some(body.clone());
            session.phase = RoutinePhase::Output;
        }
        state.save()?;
        return match state.job.view.clone() {
            Some(view) => state.deliver(view.title.clone(), None, Some(view)).await,
            None => state.deliver(body, None, None).await,
        };
    }
    let is_agent_job = state.job.no_agent != Some(true)
        || uncertain_script
        || uncertain_delivery
        || prior
            .as_ref()
            .and_then(|session| session.script_failed)
            .unwrap_or(false);
    if is_agent_job {
        let profile = effective_routine_profile(&deps.data_dir, &state.job);
        let model_error = deps
            .get_model_error
            .as_ref()
            .and_then(|resolve| resolve(profile.as_deref()))
            .or_else(|| {
                (profile.is_none() && get_main_model(deps).is_empty())
                    .then(|| "No model configured".to_owned())
            });
        if let Some(model_error) = model_error {
            let skip_reason = format!("{} did not run: {model_error}", state.name);
            let is_runtime = state.job.no_agent == Some(true)
                || state
                    .session
                    .as_ref()
                    .is_some_and(|session| session.phase == RoutinePhase::New);
            let mut tick = if state.session.is_some() {
                state
                    .fail(
                        skip_reason.clone(),
                        if is_runtime { "runtime" } else { "waiting" },
                    )
                    .await?
            } else {
                state
                    .deliver(skip_reason.clone(), Some("skipped"), None)
                    .await?
            };
            tick.skip_reason = Some(skip_reason);
            return Ok(tick);
        }
    }
    let cwd_for_script = deps
        .workdir_root
        .clone()
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
    let mut script_output = prior
        .as_ref()
        .and_then(|session| session.script_output.clone());
    let script_failed = prior
        .as_ref()
        .and_then(|session| session.script_failed)
        .unwrap_or(false);
    let script = state.job.script.as_deref().unwrap_or("").trim().to_owned();
    if uncertain_script {
        script_output = Some("The process stopped while the routine script was running. Its effects are unknown; inspect them before deciding what to do. Do not run it again blindly.".into());
    } else if !script.is_empty()
        && prior
            .as_ref()
            .is_none_or(|session| session.phase == RoutinePhase::New)
    {
        let runner = authorized_script_runner(
            deps.policy.as_ref(),
            deps.run_script
                .clone()
                .unwrap_or_else(default_script_runner),
        );
        if let Some(session) = &mut state.session {
            session.phase = RoutinePhase::ScriptRunning;
        }
        state.save()?;
        let result = runner
            .run(
                script.clone(),
                ScriptRunOptions {
                    cwd: cwd_for_script,
                    timeout_ms: deps.script_timeout_ms.unwrap_or(0),
                    env: Vec::new(),
                },
            )
            .await;
        match result {
            Err(error) => {
                return state
                    .fail(format!("{} failed: (script) {error}", state.name), "script")
                    .await;
            }
            Ok(output) if output.exit_code != 0 => {
                return state
                    .fail(
                        format!("{} failed: {}", state.name, script_failure_text(&output)),
                        "script",
                    )
                    .await;
            }
            Ok(output) => {
                script_output = Some(output.stdout);
                let _ = close_script_failure(&deps.data_dir, &state.name);
                if let Some(session) = &mut state.session {
                    session.phase = RoutinePhase::ScriptDone;
                    session.script_output = script_output.clone();
                }
                state.save()?;
            }
        }
    }
    if !is_agent_job {
        let out = script_output.unwrap_or_default().trim().to_owned();
        if out.is_empty() {
            let detail = format!(
                "[routine:{}] no_agent script produced no output",
                state.name
            );
            let _ = state.trace("routine_silent", &detail);
            state.complete()?;
            return Ok(RoutineRunnerTick {
                exhausted: false,
                ok: true,
                silent: true,
                message: String::new(),
                delivered: false,
                queued: false,
                skip_reason: None,
                failure_kind: None,
                model_skipped: false,
                summary: None,
                scheduled_at: state.scheduled_at,
            });
        }
        if !parse_wake_gate(&out).wake {
            let detail = format!("[routine:{}] wake gate: output suppressed", state.name);
            let _ = state.trace("routine_skip", &detail);
            state.complete()?;
            return Ok(RoutineRunnerTick {
                exhausted: false,
                ok: true,
                silent: true,
                message: String::new(),
                delivered: false,
                queued: false,
                skip_reason: None,
                failure_kind: None,
                model_skipped: false,
                summary: None,
                scheduled_at: state.scheduled_at,
            });
        }
        return state.deliver(out, None, None).await;
    }
    super::runner_model::run_agent_stage(
        state,
        prior,
        upgrade_dreaming,
        script,
        script_output,
        script_failed,
        started_at,
    )
    .await
}

pub fn job_outcome_from_tick(tick: RoutineRunnerTick) -> super::scheduler::JobOutcome {
    if let Some(reason) = tick.skip_reason {
        return super::scheduler::JobOutcome::skipped(reason);
    }
    if !tick.ok && !tick.delivered && !tick.queued {
        return super::scheduler::JobOutcome::Failed {
            failure_kind: tick.failure_kind.unwrap_or_else(|| "runtime".into()),
            error: tick.message,
            summary: tick.summary,
            exhausted: tick.exhausted,
        };
    }
    super::scheduler::JobOutcome::Success {
        result: Some(tick_result(&tick).to_owned()),
        summary: tick.summary,
    }
}

pub async fn run_routine_job(
    job: RoutineJob,
    deps: &RoutineRunnerDeps,
    scheduled_at: Option<chrono::DateTime<Local>>,
) -> super::scheduler::JobOutcome {
    let opts = RoutineExecuteOptions {
        scheduled_at,
        ..RoutineExecuteOptions::default()
    };
    match run_routine_tick(job, deps, Some(opts)).await {
        Ok(tick) => job_outcome_from_tick(tick),
        Err(error) => super::scheduler::JobOutcome::runtime_error(error.to_string()),
    }
}

pub struct RoutineCoreRunner {
    deps: Arc<RoutineRunnerDeps>,
}

impl RoutineCoreRunner {
    pub fn new(deps: RoutineRunnerDeps) -> Self {
        RoutineCoreRunner {
            deps: Arc::new(deps),
        }
    }
}

impl super::scheduler::RoutineRunner for RoutineCoreRunner {
    fn run(
        &self,
        job: RoutineJob,
        scheduled_at: Option<chrono::DateTime<Local>>,
    ) -> Pin<Box<dyn Future<Output = super::scheduler::JobOutcome> + Send + '_>> {
        let deps = self.deps.clone();
        Box::pin(async move { run_routine_job(job, &deps, scheduled_at).await })
    }
}
