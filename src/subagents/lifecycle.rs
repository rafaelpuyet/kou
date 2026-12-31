//! Worker and goal lifecycles: persist the run, execute rounds through the injected runner,
//! review goals, and deliver each outcome to the parent exactly once.
use futures_util::future::BoxFuture;

use super::goal::{GoalReviewInput, GoalVerdict};
use super::pool::SubagentOutcome;
use super::run_delivery::finish_run_delivery;
use super::runs::{RunPhase, SubagentRun, save_subagent_run};
use super::runtime::{CancelToken, DelegateRuntime};
use super::sessions::{
    AgentSession, AgentSessionState, append_transcript, increment_runs, load_transcript, now_iso,
    set_session_error, update_session_state,
};
use crate::session::{TranscriptMessage, TranscriptRole};

#[derive(Debug, Clone)]
pub struct WorkerRequest {
    pub session: AgentSession,
    pub agent_id: String,
    pub parent_session_id: String,
    pub task: String,
    pub history: Vec<TranscriptMessage>,
    pub run_id: String,
    pub resuming: bool,
    pub routine_owned: bool,
}

#[derive(Debug, Clone, Default)]
pub struct WorkerReply {
    pub text: String,
    pub messages: Vec<TranscriptMessage>,
}

impl WorkerReply {
    pub fn text(text: impl Into<String>) -> Self {
        WorkerReply {
            text: text.into(),
            messages: Vec::new(),
        }
    }

    pub fn with_messages(mut self, messages: Vec<TranscriptMessage>) -> Self {
        self.messages = messages;
        self
    }
}

pub trait TurnRunner: Send + Sync {
    fn run<'a>(
        &'a self,
        request: WorkerRequest,
        cancel: CancelToken,
    ) -> BoxFuture<'a, Result<WorkerReply, String>>;
}

pub struct FnRunner<F>(pub F);

impl<F> TurnRunner for FnRunner<F>
where
    F: Fn(WorkerRequest, CancelToken) -> BoxFuture<'static, Result<WorkerReply, String>>
        + Send
        + Sync,
{
    fn run<'a>(
        &'a self,
        request: WorkerRequest,
        cancel: CancelToken,
    ) -> BoxFuture<'a, Result<WorkerReply, String>> {
        (self.0)(request, cancel)
    }
}

fn outcome_goal(run: &SubagentRun) -> String {
    if run.goal.is_empty() {
        run.task.clone()
    } else {
        run.goal.clone()
    }
}

pub(super) async fn run_session(
    runtime: &DelegateRuntime,
    session: AgentSession,
    mut run: SubagentRun,
    resuming: bool,
    token: CancelToken,
) {
    let resumed_delivery = run.phase == RunPhase::Delivering && run.outcome.is_some();
    let outcome = if resumed_delivery {
        None
    } else {
        run_worker_round(runtime, &session, &mut run, resuming, &token).await
    };
    runtime.remove_active(&session.id, &token);
    if token.is_cancelled() {
        return;
    }
    if resumed_delivery {
        finish_run_delivery(runtime, &session, &mut run, None).await;
        return;
    }
    let Some(mut outcome) = outcome else {
        return;
    };
    if !run.goal.is_empty() {
        outcome.goal = run.goal.clone();
    }
    finish_run_delivery(runtime, &session, &mut run, Some(outcome)).await;
}

async fn finish_goal(
    runtime: &DelegateRuntime,
    session: &AgentSession,
    run: &mut SubagentRun,
    token: &CancelToken,
    outcome: Option<SubagentOutcome>,
) {
    runtime.remove_active(&session.id, token);
    finish_run_delivery(runtime, session, run, outcome).await;
}

pub(super) async fn run_goal_session(
    runtime: &DelegateRuntime,
    session: AgentSession,
    mut run: SubagentRun,
    resuming: bool,
    token: CancelToken,
) {
    let goal = if run.goal.is_empty() {
        session.goal.clone()
    } else {
        run.goal.clone()
    };
    run.goal = goal.clone();
    let mut next_prompt = run.next_prompt.clone().unwrap_or_else(|| run.task.clone());
    let mut pending_outcome = if (run.phase == RunPhase::Review
        || run.phase == RunPhase::Delivering)
        && run.outcome.is_some()
    {
        run.outcome.clone()
    } else {
        None
    };
    let mut first_round = resuming;

    if run.phase == RunPhase::Delivering && run.outcome.is_some() {
        finish_goal(runtime, &session, &mut run, &token, None).await;
        return;
    }
    let mut cycle = 0usize;
    loop {
        if token.is_cancelled() {
            return;
        }
        if cycle >= 12 {
            finish_goal(
                runtime,
                &session,
                &mut run,
                &token,
                Some(SubagentOutcome {
                    id: session.id.clone(),
                    goal: goal.clone(),
                    ok: false,
                    result: "The goal review did not converge after 12 cycles.".to_owned(),
                }),
            )
            .await;
            return;
        }
        cycle += 1;
        let outcome = if let Some(outcome) = pending_outcome.take() {
            first_round = false;
            outcome
        } else {
            run.phase = RunPhase::Working;
            run.task = next_prompt.clone();
            run.next_prompt = Some(next_prompt.clone());
            if let Err(error) = save_subagent_run(runtime.data_dir(), &run) {
                finish_goal(
                    runtime,
                    &session,
                    &mut run,
                    &token,
                    Some(SubagentOutcome {
                        id: session.id.clone(),
                        goal: goal.clone(),
                        ok: false,
                        result: format!("The run could not be saved: {error}"),
                    }),
                )
                .await;
                return;
            }
            let result = run_worker_round(runtime, &session, &mut run, first_round, &token).await;
            first_round = false;
            if token.is_cancelled() {
                return;
            }
            let Some(outcome) = result else {
                return;
            };
            outcome
        };
        let Some(reviewer) = runtime.reviewer() else {
            finish_goal(runtime, &session, &mut run, &token, Some(outcome)).await;
            return;
        };
        if !outcome.ok {
            finish_goal(runtime, &session, &mut run, &token, Some(outcome)).await;
            return;
        }
        run.phase = RunPhase::Review;
        run.outcome = Some(outcome.clone());
        let _ = save_subagent_run(runtime.data_dir(), &run);
        let verdict = reviewer
            .review(
                GoalReviewInput {
                    worker_session_id: format!("session-{}", session.id),
                    goal: goal.clone(),
                    answer: outcome.result.clone(),
                    profile: session.profile.clone(),
                },
                token.clone(),
            )
            .await;
        if token.is_cancelled() {
            return;
        }
        match verdict {
            Err(message) => {
                let _ = set_session_error(runtime.data_dir(), &session.id, &message);
                let _ =
                    update_session_state(runtime.data_dir(), &session.id, AgentSessionState::Idle);
                finish_goal(
                    runtime,
                    &session,
                    &mut run,
                    &token,
                    Some(SubagentOutcome {
                        id: session.id.clone(),
                        goal: goal.clone(),
                        ok: false,
                        result: format!("The reviewer failed: {message}"),
                    }),
                )
                .await;
                return;
            }
            Ok(GoalVerdict::Completed) => {
                finish_goal(runtime, &session, &mut run, &token, Some(outcome)).await;
                return;
            }
            Ok(GoalVerdict::Aborted { feedback }) => {
                finish_goal(
                    runtime,
                    &session,
                    &mut run,
                    &token,
                    Some(SubagentOutcome {
                        id: session.id.clone(),
                        goal: goal.clone(),
                        ok: false,
                        result: format!(
                            "Goal aborted by the reviewer: {feedback}\n\nWorker's last report:\n{}",
                            outcome.result
                        ),
                    }),
                )
                .await;
                return;
            }
            Ok(GoalVerdict::Incomplete { feedback }) => {
                next_prompt = feedback;
                run.phase = RunPhase::Working;
                run.task = next_prompt.clone();
                run.next_prompt = Some(next_prompt.clone());
                run.task_stored = false;
                run.outcome = None;
                run.outcome_at = None;
                let _ = save_subagent_run(runtime.data_dir(), &run);
            }
        }
    }
}

async fn run_worker_round(
    runtime: &DelegateRuntime,
    session: &AgentSession,
    run: &mut SubagentRun,
    resuming: bool,
    token: &CancelToken,
) -> Option<SubagentOutcome> {
    let result = worker_round_inner(runtime, session, run, resuming, token).await;
    if token.is_cancelled() {
        return None;
    }
    match result {
        Ok(outcome) => Some(outcome),
        Err(message) => {
            let _ = set_session_error(runtime.data_dir(), &session.id, &message);
            let _ = update_session_state(runtime.data_dir(), &session.id, AgentSessionState::Idle);
            Some(SubagentOutcome {
                id: session.id.clone(),
                goal: outcome_goal(run),
                ok: false,
                result: message,
            })
        }
    }
}

async fn worker_round_inner(
    runtime: &DelegateRuntime,
    session: &AgentSession,
    run: &mut SubagentRun,
    resuming: bool,
    token: &CancelToken,
) -> Result<SubagentOutcome, String> {
    let data_dir = runtime.data_dir();
    let agent_id = format!("session-{}", session.id);
    set_session_error(data_dir, &session.id, "").map_err(|error| error.to_string())?;
    if token.is_cancelled() {
        return Err("cancelled".to_owned());
    }
    let task = run.task.clone();
    if !run.task_stored {
        let already = if resuming {
            load_transcript(data_dir, &agent_id)?
                .last()
                .is_some_and(|last| last.role == TranscriptRole::User && last.content == task)
        } else {
            false
        };
        if !already {
            append_transcript(
                data_dir,
                &agent_id,
                &[TranscriptMessage {
                    role: TranscriptRole::User,
                    content: task.clone(),
                    name: None,
                    at: Some(now_iso()),
                    raw: None,
                }],
            )?;
        }
        run.task_stored = true;
        save_subagent_run(data_dir, run).map_err(|error| error.to_string())?;
    }
    if token.is_cancelled() {
        return Err("cancelled".to_owned());
    }
    let history = load_transcript(data_dir, &agent_id)?;
    let parent_session_id = run.parent_session_id.clone().unwrap_or_default();
    let Some(_permit) = runtime.acquire_permit(token).await else {
        return Err("cancelled".to_owned());
    };
    if token.is_cancelled() {
        return Err("cancelled".to_owned());
    }
    let request = WorkerRequest {
        session: session.clone(),
        agent_id: agent_id.clone(),
        parent_session_id,
        task,
        history,
        run_id: run.run_id.clone(),
        resuming,
        routine_owned: run.routine_owned,
    };
    let reply = runtime
        .runner()
        .run(request, token.clone())
        .await
        .map_err(|error| error.to_string())?;
    if token.is_cancelled() {
        return Err("cancelled".to_owned());
    }
    if !reply.messages.is_empty() {
        append_transcript(data_dir, &agent_id, &reply.messages)?;
    }
    if !reply.text.trim().is_empty() {
        increment_runs(data_dir, &session.id).map_err(|error| error.to_string())?;
    }
    update_session_state(data_dir, &session.id, AgentSessionState::Idle)
        .map_err(|error| error.to_string())?;
    Ok(SubagentOutcome {
        id: session.id.clone(),
        goal: outcome_goal(run),
        ok: true,
        result: reply.text,
    })
}
