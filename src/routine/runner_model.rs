//! Agent stage of a routine run: hybrid wake gate, prompt assembly, model execution and delivery.
use super::RoutineError;
use super::executions::build_dreaming_evidence;
use super::jobs::{
    RoutineMessageOptions, build_routine_user_message, resolve_routine_skills,
    routine_empty_output_reason, routine_skill_config_reader, routine_skill_resolver,
};
use super::jobs_types::RoutineSkillDeps;
use super::runner_state::RunState;
use super::runner_types::{RoutineExecuteOptions, RoutineRunnerTick};
use super::script_runner::parse_wake_gate;
use super::sessions::{
    RoutinePhase, RoutineSession, lend_session, read_chat_snapshot, returned_session,
};
use super::state::{format_state_for_prompt, load_state};
use super::time::parse_iso_millis;

fn skill_deps(deps: &super::runner_types::RoutineRunnerDeps) -> RoutineSkillDeps {
    RoutineSkillDeps {
        data_dir: deps.data_dir.clone(),
        skills_dir: deps.skills_dir.clone(),
        read_skill: deps.read_skill.clone(),
        read_config: deps.read_config.clone(),
    }
}

pub(super) async fn run_agent_stage(
    mut state: RunState<'_>,
    prior: Option<RoutineSession>,
    upgrade_dreaming: bool,
    script: String,
    script_output: Option<String>,
    script_failed: bool,
    started_at: chrono::DateTime<chrono::Local>,
) -> Result<RoutineRunnerTick, RoutineError> {
    let deps = state.deps;
    let saved_assignment = if upgrade_dreaming {
        None
    } else {
        prior
            .as_ref()
            .and_then(|session| session.user_message.clone())
    };
    let mut hybrid_prompt = None;
    let mut hybrid_skills = None;
    if !script.is_empty() && !script_failed {
        let gate = parse_wake_gate(script_output.as_deref().unwrap_or(""));
        if !gate.wake && saved_assignment.is_none() {
            let detail = format!("[routine:{}] wake gate: agent skipped", state.name);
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
                model_skipped: true,
                summary: None,
                scheduled_at: state.scheduled_at,
            });
        }
        hybrid_prompt = gate.prompt;
        hybrid_skills = gate.skills;
    }
    let hybrid_override = hybrid_prompt.is_some() || hybrid_skills.is_some();
    let effective_skills = hybrid_skills.or_else(|| state.job.skills.clone());
    let effective_prompt = hybrid_prompt
        .clone()
        .unwrap_or_else(|| state.job.prompt.clone());
    let skill_deps = skill_deps(deps);
    let resolver = routine_skill_resolver(&skill_deps);
    let config_reader = routine_skill_config_reader(&skill_deps);
    let resolved_skills = match resolve_routine_skills(
        effective_skills.as_deref(),
        &resolver,
        Some(&config_reader),
    ) {
        Ok(skills) => skills,
        Err(error) => {
            return state
                .fail(
                    format!("{} failed: (preflight) {error}", state.name),
                    "runtime",
                )
                .await;
        }
    };
    let chat = if state.destination.is_empty() {
        Vec::new()
    } else {
        read_chat_snapshot(
            &deps.data_dir,
            &state.destination,
            super::jobs::ROUTINE_CHAT_LIMIT,
        )
    };
    let temporal = crate::util::temporal::transcript_when(
        &deps.data_dir,
        &state.destination,
        chrono::Utc::now(),
    );
    let state_block = load_state(&deps.data_dir, &state.name)
        .map(|state| format_state_for_prompt(&state.entries, 1500))
        .unwrap_or_default();
    let mut effective_job = state.job.clone();
    if hybrid_override {
        effective_job.prompt = effective_prompt;
        effective_job.skills = effective_skills;
    }
    let case_text = state
        .notification_case
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let mut evidence_parts = Vec::new();
    if let Some(case_text) = &case_text {
        evidence_parts.push(case_text.clone());
    }
    if saved_assignment.is_none()
        && state.dreaming
        && let Ok(evidence) = build_dreaming_evidence(&deps.data_dir)
    {
        evidence_parts.push(evidence);
    }
    let evidence = (!evidence_parts.is_empty()).then(|| evidence_parts.join("\n\n"));
    let scheduled_at = state
        .session
        .as_ref()
        .and_then(|session| session.scheduled_at.as_deref())
        .and_then(parse_iso_millis)
        .and_then(super::registry_catchup::local_from_millis)
        .or(state.scheduled_at);
    let user_message = match saved_assignment {
        Some(saved) => saved,
        None => build_routine_user_message(
            &effective_job,
            &resolved_skills,
            &RoutineMessageOptions {
                temporal: Some(&temporal),
                scheduled_at,
                started_at: Some(started_at),
                chat: &chat,
                manual: state.manual,
                script_output: script_output.as_deref(),
                state_block: (!state_block.is_empty()).then_some(state_block.as_str()),
                evidence: evidence.as_deref(),
                notification: case_text.is_some(),
                dreaming: state.dreaming,
            },
        ),
    };
    let Some(executor) = deps.execute.as_ref() else {
        return Err(RoutineError::Invalid("execute handler is required".into()));
    };
    if upgrade_dreaming && let Some(session) = &mut state.session {
        session.definition = Some(state.job.clone());
        if let Some(messages) = &mut session.messages
            && let Some(first) = messages.iter_mut().find(|message| {
                message.get("role").and_then(|value| value.as_str()) == Some("user")
            })
            && let Some(object) = first.as_object_mut()
        {
            object.insert(
                "content".into(),
                serde_json::Value::String(user_message.clone()),
            );
        }
    }
    if let Some(session) = &mut state.session {
        session.user_message = Some(user_message.clone());
        session.phase = RoutinePhase::Model;
    }
    state.save()?;
    let instruction = if prior
        .as_ref()
        .is_some_and(|session| session.phase == RoutinePhase::Delivering)
    {
        format!(
            "{user_message}\n\nA previous delivery may have completed before interruption. The proposed message was: {}\nCheck what the person received before deciding whether to deliver; do not send it twice.",
            prior
                .as_ref()
                .and_then(|session| session.output.clone())
                .unwrap_or_default()
        )
    } else {
        user_message
    };
    let lent = state.session.as_ref().map(lend_session);
    let execute_opts = RoutineExecuteOptions {
        scheduled_at: state.scheduled_at,
        notification_case: state.notification_case.clone(),
        notification: state.notification.clone(),
        report: lent.as_ref().map(|(_, report)| report.clone()),
        session: lent.as_ref().map(|(session, _)| session.clone()),
    };
    let result = executor(state.job.clone(), instruction, execute_opts).await;
    if let Some((session, report)) = &lent {
        state.session = Some(returned_session(session, report));
    }
    let output = match result {
        Ok(output) => output,
        Err(error) => {
            return state
                .fail(format!("{} failed: {error}", state.name), "runtime")
                .await;
        }
    };
    let report = state
        .session
        .as_ref()
        .and_then(|session| session.report.clone());
    let report_status = report.as_ref().and_then(|report| report.status.as_deref());
    if report_status == Some("failed") {
        let summary = report
            .and_then(|report| report.summary)
            .map(|summary| summary.trim().to_owned())
            .filter(|summary| !summary.is_empty())
            .unwrap_or_else(|| "The routine reported a failed run without a summary.".into());
        return state
            .fail(format!("{} failed: {summary}", state.name), "task")
            .await;
    }
    if let Some(reason) = routine_empty_output_reason(&output) {
        return state
            .fail(format!("{} failed: {reason}", state.name), "task")
            .await;
    }
    if report.is_some() && report_status.is_none() {
        return state
            .fail(
                format!(
                    "{} failed: The routine finished without recording its outcome via routine log.",
                    state.name
                ),
                "task",
            )
            .await;
    }
    if let Some(session) = &mut state.session {
        session.output = Some(output.clone());
        session.phase = RoutinePhase::Output;
    }
    state.save()?;
    state.deliver(output, None, None).await
}
