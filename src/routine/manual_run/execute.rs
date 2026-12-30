//! Agent and script stage of a manual routine run.
use std::path::PathBuf;

use super::super::RoutineError;
use super::super::defaults::DREAMING_NAME;
use super::super::executions::{RoutineExecution, append_execution, build_dreaming_evidence};
use super::super::jobs::{
    RoutineMessageOptions, build_routine_user_message, resolve_routine_skills,
    routine_empty_output_reason, routine_skill_config_reader, routine_skill_resolver,
};
use super::super::model::RoutineJob;
use super::super::runner_helpers::get_main_model;
use super::super::script_failure::close_script_failure;
use super::super::script_runner::{
    ScriptRunOptions, authorized_script_runner, default_script_runner, parse_wake_gate,
    script_failure_text,
};
use super::super::sessions::{
    RoutinePhase, RoutineSession, lend_session, read_chat_snapshot, returned_session,
    save_routine_session,
};
use super::super::state::{format_state_for_prompt, load_state};
use super::super::tool_schema::RoutineJobToolDeps;
use super::{ManualRoutineRunResult, now_iso, skill_deps};

pub(super) struct ManualRun<'a> {
    pub(super) deps: &'a RoutineJobToolDeps,
    pub(super) current: &'a RoutineJob,
    pub(super) name: String,
    pub(super) destination: String,
    pub(super) profile: Option<String>,
    pub(super) session: Option<RoutineSession>,
}

impl<'a> ManualRun<'a> {
    fn save(&self) -> Result<(), RoutineError> {
        if let Some(session) = &self.session {
            save_routine_session(&self.deps.data_dir, session)?;
        }
        Ok(())
    }

    fn complete(&mut self, result: &str, started_at: &str) -> Result<(), RoutineError> {
        if let Some(session) = &mut self.session {
            session.phase = RoutinePhase::Complete;
        }
        self.save()?;
        let summary = self
            .session
            .as_ref()
            .and_then(|session| session.report.as_ref())
            .and_then(|report| report.summary.clone());
        let _ = append_execution(
            &self.deps.data_dir,
            &RoutineExecution {
                job: self.name.clone(),
                started_at: started_at.to_owned(),
                ended_at: now_iso(),
                ok: true,
                result: Some(result.to_owned()),
                summary,
                failure_kind: None,
                error: None,
                skip_reason: None,
                next_run_at: None,
                scheduled_at: None,
                session_id: Some(self.destination.clone()),
            },
        );
        Ok(())
    }

    fn record_failure(
        &mut self,
        error: String,
        failure_kind: &str,
        started_at: &str,
    ) -> Result<ManualRoutineRunResult, RoutineError> {
        let summary = self
            .session
            .as_ref()
            .and_then(|session| session.report.as_ref())
            .and_then(|report| report.summary.clone());
        if let Some(session) = &mut self.session {
            session.phase = RoutinePhase::Complete;
        }
        self.save()?;
        append_execution(
            &self.deps.data_dir,
            &RoutineExecution {
                job: self.name.clone(),
                started_at: started_at.to_owned(),
                ended_at: now_iso(),
                ok: false,
                result: None,
                summary,
                failure_kind: Some(failure_kind.to_owned()),
                error: Some(error.clone()),
                skip_reason: None,
                next_run_at: None,
                scheduled_at: None,
                session_id: Some(self.destination.clone()),
            },
        )?;
        Ok(ManualRoutineRunResult::error(error))
    }

    pub(super) async fn run(
        mut self,
        started_at: &str,
    ) -> Result<ManualRoutineRunResult, RoutineError> {
        let script = self
            .current
            .script
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_owned();
        let mut script_output = self
            .session
            .as_ref()
            .and_then(|session| session.script_output.clone());
        let script_failed = self
            .session
            .as_ref()
            .and_then(|session| session.script_failed)
            .unwrap_or(false);
        if self
            .session
            .as_ref()
            .is_some_and(|session| session.phase == RoutinePhase::ScriptRunning)
        {
            script_output = Some("The process stopped while the routine script was running. Its effects are unknown; inspect them before deciding what to do. Do not run it again blindly.".into());
        } else if !script.is_empty()
            && self
                .session
                .as_ref()
                .is_none_or(|session| session.phase == RoutinePhase::New)
        {
            let runner =
                authorized_script_runner(self.deps.policy.as_ref(), default_script_runner());
            if let Some(session) = &mut self.session {
                session.phase = RoutinePhase::ScriptRunning;
            }
            self.save()?;
            let result = runner
                .run(
                    script.clone(),
                    ScriptRunOptions {
                        cwd: self.deps.workdir_root.clone().unwrap_or_else(|| {
                            std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
                        }),
                        timeout_ms: 0,
                        env: Vec::new(),
                    },
                )
                .await;
            match result {
                Ok(output) if output.exit_code != 0 => {
                    return self.record_failure(
                        format!("{} failed: {}", self.name, script_failure_text(&output)),
                        "runtime",
                        started_at,
                    );
                }
                Ok(output) => {
                    script_output = Some(output.stdout);
                    let _ = close_script_failure(&self.deps.data_dir, &self.name);
                    if let Some(session) = &mut self.session {
                        session.phase = RoutinePhase::ScriptDone;
                        session.script_output = script_output.clone();
                    }
                    self.save()?;
                }
                Err(error) => {
                    return self.record_failure(
                        format!("{} failed: (script) {error}", self.name),
                        "runtime",
                        started_at,
                    );
                }
            }
        }
        let is_agent_job = self.current.no_agent != Some(true);
        if !is_agent_job {
            let out = script_output.unwrap_or_default().trim().to_owned();
            if script_failed {
                return self.record_failure(
                    format!("{} failed: {out}", self.name),
                    "runtime",
                    started_at,
                );
            }
            if out.is_empty() {
                self.complete("silent", started_at)?;
                return Ok(ManualRoutineRunResult {
                    ok: true,
                    silent: Some(true),
                    output: Some(String::new()),
                    message: Some("script produced no output".into()),
                    ..ManualRoutineRunResult::default()
                });
            }
            if !parse_wake_gate(&out).wake {
                self.complete("silent", started_at)?;
                return Ok(ManualRoutineRunResult {
                    ok: true,
                    silent: Some(true),
                    output: Some(String::new()),
                    message: Some("wake gate suppressed output".into()),
                    ..ManualRoutineRunResult::default()
                });
            }
            self.complete("returned", started_at)?;
            return Ok(ManualRoutineRunResult {
                ok: true,
                executed: Some(self.name.clone()),
                output: Some(out),
                message: Some("script-only output".into()),
                ..ManualRoutineRunResult::default()
            });
        }
        let mut hybrid_prompt = None;
        let mut hybrid_skills = None;
        if !script.is_empty()
            && !script_failed
            && self
                .session
                .as_ref()
                .is_none_or(|session| session.phase != RoutinePhase::ScriptRunning)
        {
            let gate = parse_wake_gate(script_output.as_deref().unwrap_or(""));
            if !gate.wake {
                self.complete("model_skipped", started_at)?;
                return Ok(ManualRoutineRunResult {
                    ok: true,
                    silent: Some(true),
                    output: Some(String::new()),
                    message: Some("wake gate: agent skipped".into()),
                    ..ManualRoutineRunResult::default()
                });
            }
            hybrid_prompt = gate.prompt;
            hybrid_skills = gate.skills;
        }
        let hybrid_override = hybrid_prompt.is_some() || hybrid_skills.is_some();
        let skill_deps = skill_deps(self.deps);
        let resolver = routine_skill_resolver(&skill_deps);
        let config_reader = routine_skill_config_reader(&skill_deps);
        let effective_skills = hybrid_skills.or_else(|| self.current.skills.clone());
        let effective_prompt = hybrid_prompt
            .clone()
            .unwrap_or_else(|| self.current.prompt.clone());
        let resolved = match resolve_routine_skills(
            effective_skills.as_deref(),
            &resolver,
            Some(&config_reader),
        ) {
            Ok(resolved) => resolved,
            Err(error) => {
                return self.record_failure(
                    format!("{} failed: (preflight) {error}", self.name),
                    "runtime",
                    started_at,
                );
            }
        };
        let chat = read_chat_snapshot(
            &self.deps.data_dir,
            &self.destination,
            super::super::jobs::ROUTINE_CHAT_LIMIT,
        );
        let temporal = crate::util::temporal::transcript_when(
            &self.deps.data_dir,
            &self.destination,
            chrono::Utc::now(),
        );
        let state_block = load_state(&self.deps.data_dir, &self.name)
            .map(|state| format_state_for_prompt(&state.entries, 1500))
            .unwrap_or_default();
        let mut effective_job = self.current.clone();
        if hybrid_override {
            effective_job.prompt = effective_prompt;
            effective_job.skills = effective_skills;
        }
        let evidence = if self.current.is_system() && self.name == DREAMING_NAME {
            build_dreaming_evidence(&self.deps.data_dir).ok()
        } else {
            None
        };
        let resumed_assignment = self
            .session
            .as_ref()
            .filter(|session| session.messages.is_some())
            .and_then(|session| session.user_message.clone());
        let user_message = resumed_assignment.unwrap_or_else(|| {
            build_routine_user_message(
                &effective_job,
                &resolved,
                &RoutineMessageOptions {
                    temporal: Some(&temporal),
                    manual: true,
                    chat: &chat,
                    script_output: script_output.as_deref(),
                    state_block: (!state_block.is_empty()).then_some(state_block.as_str()),
                    evidence: evidence.as_deref(),
                    dreaming: evidence.is_some(),
                    ..RoutineMessageOptions::default()
                },
            )
        });
        let mut output = String::new();
        if let Some(executor) = &self.deps.execute {
            if let Some(session) = &mut self.session {
                session.phase = RoutinePhase::Model;
                session.user_message = Some(user_message.clone());
            }
            self.save()?;
            let lent = self.session.as_ref().map(lend_session);
            let options = super::super::runner_types::RoutineExecuteOptions {
                scheduled_at: None,
                notification_case: None,
                notification: self
                    .session
                    .as_ref()
                    .and_then(|session| session.notification.clone()),
                report: lent.as_ref().map(|(_, report)| report.clone()),
                session: lent.as_ref().map(|(session, _)| session.clone()),
            };
            let result = executor(self.current.clone(), user_message.clone(), options).await;
            if let Some((session, report)) = &lent {
                self.session = Some(returned_session(session, report));
            }
            match result {
                Ok(text) => output = text,
                Err(error) => {
                    let _ = self.record_failure(error.clone(), "runtime", started_at)?;
                    return Err(RoutineError::Invalid(error));
                }
            }
            self.save()?;
        }
        let report = self
            .session
            .as_ref()
            .and_then(|session| session.report.clone());
        if report.as_ref().and_then(|report| report.status.as_deref()) == Some("failed") {
            let summary = report
                .and_then(|report| report.summary)
                .map(|summary| summary.trim().to_owned())
                .filter(|summary| !summary.is_empty())
                .unwrap_or_else(|| "The routine reported a failed run without a summary.".into());
            return self.record_failure(
                format!("{} failed: {summary}", self.name),
                "task",
                started_at,
            );
        }
        if let Some(empty) = routine_empty_output_reason(&output) {
            return self.record_failure(
                format!("{} failed: {empty}", self.name),
                "task",
                started_at,
            );
        }
        if report.is_some()
            && report
                .as_ref()
                .and_then(|report| report.status.as_deref())
                .is_none()
        {
            return self.record_failure(
                format!(
                    "{} failed: The routine finished without recording its outcome via routine log.",
                    self.name
                ),
                "task",
                started_at,
            );
        }
        self.complete("returned", started_at)?;
        let model_name = self
            .deps
            .model_name_for
            .as_ref()
            .map(|resolve| resolve(self.profile.as_deref()))
            .unwrap_or_else(|| {
                get_main_model(&super::super::runner_types::RoutineRunnerDeps {
                    main_model: self.deps.main_model.clone(),
                    ..super::super::runner_types::RoutineRunnerDeps::default()
                })
            });
        Ok(ManualRoutineRunResult {
            ok: true,
            executed: Some(self.name.clone()),
            output: Some(output),
            message: Some(format!("executed with model: {model_name}")),
            prompt: Some(user_message),
            ..ManualRoutineRunResult::default()
        })
    }
}
