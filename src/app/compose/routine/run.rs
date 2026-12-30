//! Routine job execution: prompt assembly, tool filtering, fallback chain, report log hint
//! and activity report recording.
use std::future::Future;
use std::sync::{Mutex, PoisonError};

use chrono::Local;

use crate::app::routine::RoutineRole;
use crate::app::tools::is_dreaming;
use crate::gateway::call::channel::{CallStep, VoiceChannel};
use crate::llm::messages::ChatMessage;
use crate::llm::stream::Transport;
use crate::memory::{
    ActivityReportOptions, DREAMING_KEEP_DAYS, append_activity_report, close_dreaming_run,
    dreaming_date, ensure_dreaming_run, prune_dreaming_drafts, verified_dreaming_root,
};
use crate::routine::{
    RoutineExecuteOptions, RoutineJob, finish_dreaming_run, routine_session_destination,
    routine_title,
};
use crate::tools::registry::ToolRegistry;
use crate::tools::send_message::SendRef;
use crate::tools::{RunScope, with_run_scope};
use crate::util::cancel::TurnCancellation;

use super::agent::RoutineAgent;
use super::model::{Answer, ModelStage};
use super::run_guard::{RunningRun, only_routine_log};
use super::run_log::RunLog;

const ROUTINE_LOG_HINT: &str = "You finished without recording this run's outcome. Call `routine log` now with your own name, status \"success\" or \"failed\", and a short summary of what happened and what remains open. Do not repeat work or call `send_message` again.";

const INTERRUPTED: &str = "interrupted";

fn locked<T>(value: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

struct RoutineRun<'a> {
    job: &'a RoutineJob,
    opts: &'a RoutineExecuteOptions,
    registry: &'a ToolRegistry,
    system: &'a str,
    destination: &'a str,
    scope: RunScope,
}

impl<T: Transport + Clone + 'static> RoutineAgent<T> {
    /// The run itself, or what a call that joined it asked for next.
    async fn run_step(
        &self,
        run: &RoutineRun<'_>,
        step: CallStep,
        send_ref: SendRef,
    ) -> Result<String, String> {
        tokio::select! {
            output = self.model_steps(run, &step, send_ref) => output,
            _ = step.cancel.cancelled() => Err(INTERRUPTED.to_owned()),
        }
    }

    async fn model_steps(
        &self,
        run: &RoutineRun<'_>,
        step: &CallStep,
        send_ref: SendRef,
    ) -> Result<String, String> {
        let RoutineRun { job, opts, .. } = *run;
        let voice = run
            .scope
            .voice
            .clone()
            .unwrap_or_else(VoiceChannel::from_user);
        let scope = RunScope {
            send_ref: Some(send_ref.clone()),
            cancel: Some(step.cancel.clone()),
            ..run.scope.clone()
        };
        let log = RunLog::new(
            self.data_dir.clone(),
            opts.clone(),
            send_ref.clone(),
            voice,
            &step.text(),
        );
        let first = ModelStage {
            registry: run.registry,
            journal: &log,
            system: run.system,
            max_iterations: self.max_iterations,
            prefer_fallback: false,
        };
        let resumed = || log.messages();
        let answer = self
            .observed(job, opts, run.destination, || {
                self.attempt(job, &scope, &first, &resumed)
            })
            .await?;
        log.report_tools();
        let output = send_ref
            .staged_text()
            .unwrap_or_else(|| answer.outcome.final_text.clone());
        if let Some(messages) = log.closing_messages(&output, ROUTINE_LOG_HINT) {
            let log_registry = only_routine_log(run.registry)?;
            let closing = ModelStage {
                registry: &log_registry,
                max_iterations: 2,
                prefer_fallback: answer.used_fallback,
                ..first
            };
            let asked = || messages.clone();
            self.observed(job, opts, run.destination, || {
                self.attempt(job, &scope, &closing, &asked)
            })
            .await?;
        }
        Ok(output)
    }

    async fn attempt(
        &self,
        job: &RoutineJob,
        scope: &RunScope,
        stage: &ModelStage<'_>,
        messages: &(dyn Fn() -> Vec<ChatMessage> + Sync),
    ) -> Result<Answer, String> {
        let route = self.route(job)?;
        let scope = RunScope {
            model_profile: Some(route.chosen.profile.clone()),
            capabilities: Some(route.chosen.capabilities),
            ..scope.clone()
        };
        with_run_scope(scope, self.answer(&route, stage, messages)).await
    }

    /// Counts the attempt in the profile's health; a saved run also gets the later retries.
    async fn observed<R, F, Fut>(
        &self,
        job: &RoutineJob,
        opts: &RoutineExecuteOptions,
        destination: &str,
        mut execute: F,
    ) -> Result<R, String>
    where
        F: FnMut() -> Fut,
        Fut: Future<Output = Result<R, String>>,
    {
        let profile = || {
            self.route(job)
                .map(|route| route.chosen.profile)
                .unwrap_or_else(|_| self.default_profile.clone())
        };
        match &opts.session {
            Some(session) => {
                self.health
                    .routine(&self.data_dir, profile, session, destination, execute)
                    .await
            }
            None => self.health.run(&profile(), execute(), "").await,
        }
    }

    pub(super) async fn run_job(
        &self,
        job: RoutineJob,
        user_message: String,
        opts: RoutineExecuteOptions,
    ) -> Result<String, String> {
        let _running = RunningRun::start(&self.running, &job, &opts)?;
        let route = self.route(&job)?;
        let dreaming = is_dreaming(&job);
        let now = Local::now();
        let run_date = dreaming.then(|| dreaming_date(now));
        if let Some(date) = &run_date {
            let _ = prune_dreaming_drafts(
                &self.data_dir,
                Some(&self.memory_opts),
                DREAMING_KEEP_DAYS,
                now,
            );
            ensure_dreaming_run(&self.data_dir, date, now, Some(&self.memory_opts));
        }
        let result = self
            .run_job_inner(
                &job,
                &user_message,
                &opts,
                &route.chosen,
                dreaming,
                run_date.as_deref(),
            )
            .await;
        if let Some(date) = &run_date {
            match &result {
                Ok(text) => {
                    let report = opts
                        .report
                        .as_ref()
                        .and_then(|handle| handle.lock().ok().map(|guard| guard.clone()));
                    let _ = finish_dreaming_run(
                        &self.data_dir,
                        Some(&self.memory_opts),
                        date,
                        report.as_ref(),
                        text,
                        Local::now(),
                    );
                }
                Err(error) => {
                    close_dreaming_run(
                        &self.data_dir,
                        date,
                        error,
                        Local::now(),
                        Some(&self.memory_opts),
                    );
                }
            }
        }
        result
    }

    async fn run_job_inner(
        &self,
        job: &RoutineJob,
        user_message: &str,
        opts: &RoutineExecuteOptions,
        chosen: &crate::app::turn::ChosenModel,
        dreaming: bool,
        run_date: Option<&str>,
    ) -> Result<String, String> {
        let send_ref = SendRef::silent_channel();
        let run_registry = self.run_tools(
            self.routine_tool_deps(Some((job, opts.report.clone()))),
            &send_ref,
        )?;
        let role = if dreaming {
            RoutineRole::Dreaming
        } else {
            RoutineRole::Routine
        };
        let draft_root = run_date.and_then(|date| {
            verified_dreaming_root(&self.data_dir, Some(&self.memory_opts))
                .ok()
                .map(|root| root.join(date))
        });
        let system = self.run_prompt(&chosen.model, &run_registry, role, draft_root.as_deref())?;
        let destination = routine_session_destination(&self.data_dir, job.session_id.as_deref());
        let run_id = opts.session.as_ref().map_or_else(
            || format!("routine-{}", job.name),
            |session| {
                let session = session.lock().unwrap_or_else(PoisonError::into_inner);
                session.id.clone()
            },
        );
        let voice = VoiceChannel::new(
            if opts.notification.is_some() {
                "notification"
            } else {
                "routine"
            },
            Some(routine_title(&job.name, job.title.as_deref())),
        );
        let scope = RunScope {
            voice: Some(voice.clone()),
            routine_name: Some(job.name.clone()),
            chat_session_id: Some(destination.clone()),
            session_id: Some(run_id.clone()),
            approver: self.pre_approver.clone(),
            signal: Some(self.stopping.clone()),
            ..RunScope::default()
        };
        let run = RoutineRun {
            job,
            opts,
            registry: &run_registry,
            system: &system,
            destination: &destination,
            scope,
        };
        let last_ref = Mutex::new(send_ref);
        let output = voice
            .drive(
                user_message,
                &TurnCancellation::new(),
                &|_| {},
                || INTERRUPTED.to_owned(),
                |step| {
                    let send_ref = if step.first {
                        locked(&last_ref).clone()
                    } else {
                        let fresh = SendRef::silent_channel();
                        *locked(&last_ref) = fresh.clone();
                        fresh
                    };
                    self.run_step(&run, step, send_ref)
                },
            )
            .await?;
        let send_ref = locked(&last_ref).clone();
        let call = voice.call_id();
        let mut call_summary = None;
        if let Some(report) = &opts.report {
            let (status, summary, tools) = {
                let guard = report
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                (
                    guard.status.clone(),
                    guard.summary.clone(),
                    guard.tools.clone(),
                )
            };
            call_summary = call.as_ref().and(summary.clone());
            if !dreaming && status.as_deref() == Some("success") {
                let summary = summary
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or_else(|| match tools.filter(|items| !items.is_empty()) {
                        Some(items) => {
                            format!("No work summary. Tools invoked: {}.", items.join(", "))
                        }
                        None => "No work summary supplied.".to_owned(),
                    });
                let date = crate::config::clock::local_dmy_now();
                let origin = if opts.notification.is_some() {
                    "notification"
                } else {
                    "routine"
                };
                let _ = append_activity_report(
                    &self.data_dir,
                    &date,
                    &format!(
                        "[{origin}:{}{}] {summary}",
                        job.name,
                        call.as_ref()
                            .map(|id| format!(" call:{id}"))
                            .unwrap_or_default()
                    ),
                    Some(&self.memory_opts),
                    Some(&run_id),
                    Some(ActivityReportOptions {
                        session_id: Some(destination.clone()),
                        routine: Some(job.name.clone()),
                        source: Some(origin.to_owned()),
                        ..ActivityReportOptions::default()
                    }),
                );
            }
        }
        if let Some(handoff) = send_ref
            .context()
            .or(call_summary)
            .filter(|value| !value.trim().is_empty())
            && let Ok(db) = crate::storage::open_db(&self.data_dir)
        {
            let store = crate::session::SessionStore::open(db);
            let at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let row = crate::session::TranscriptMessage {
                role: crate::session::TranscriptRole::User,
                content: format!(
                    "[routine:{} @ {at}] Private context (no user delivery): {}{handoff}",
                    job.name,
                    call.map(|id| format!("Call {id}. ")).unwrap_or_default()
                ),
                name: Some("routine".to_owned()),
                at: None,
                raw: None,
            };
            let _ = store.append_messages(&destination, &[row]);
        }
        Ok(output)
    }
}
