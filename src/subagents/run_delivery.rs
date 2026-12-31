//! Durable delivery of a finished run to its parent, with tagged notices and deduplication.
use super::delivery::{subagent_result_message, subagent_result_tag};
use super::runs::{RunPhase, SubagentRun, clear_subagent_run, save_subagent_run};
use super::runtime::DelegateRuntime;
use super::sessions::{AgentSession, clear_turn_checkpoint, now_iso, open_store};
use crate::session::{SessionStore, TranscriptMessage};

pub async fn finish_run_delivery(
    runtime: &DelegateRuntime,
    session: &AgentSession,
    run: &mut SubagentRun,
    outcome: Option<super::pool::SubagentOutcome>,
) {
    let data_dir = runtime.data_dir();
    let mut changed = false;
    if let Some(outcome) = outcome {
        run.phase = RunPhase::Delivering;
        run.outcome = Some(outcome);
        changed = true;
    }
    if run.outcome.is_some() && run.outcome_at.is_none() {
        run.outcome_at = Some(now_iso());
        changed = true;
    }
    if changed && save_subagent_run(data_dir, run).is_err() {
        return;
    }
    if !deliver_outcome(runtime, session, run).await {
        return;
    }
    let _ = clear_subagent_run(data_dir, &session.id, Some(&run.run_id));
    let _ = clear_turn_checkpoint(
        data_dir,
        &format!("session-{}", session.id),
        Some(&run.run_id),
    );
}

fn persist_child_notice(
    data_dir: &std::path::Path,
    agent_id: &str,
    tag: &str,
    notice: &TranscriptMessage,
) -> Result<(), String> {
    let store = open_store(data_dir).map_err(|error| error.to_string())?;
    let messages = store
        .load_transcript(agent_id)
        .map_err(|error| error.to_string())?;
    if messages.iter().any(|message| message.content.contains(tag)) {
        return Ok(());
    }
    store
        .append_messages(agent_id, std::slice::from_ref(notice))
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn transcript_has_tag(store: &SessionStore, agent_id: &str, tag: &str) -> Result<bool, String> {
    let messages = store
        .load_transcript(agent_id)
        .map_err(|error| error.to_string())?;
    Ok(messages.iter().any(|message| message.content.contains(tag)))
}

async fn deliver_outcome(
    runtime: &DelegateRuntime,
    session: &AgentSession,
    run: &SubagentRun,
) -> bool {
    let Some(outcome) = run.outcome.clone() else {
        return false;
    };
    let at = run.outcome_at.clone().unwrap_or_else(now_iso);
    let agent_id = format!("session-{}", session.id);
    let tag = format!(
        "[subagent-result:{}]",
        subagent_result_tag(&outcome.id, &at)
    );
    let notice = subagent_result_message(&outcome, &at);
    if persist_child_notice(runtime.data_dir(), &agent_id, &tag, &notice).is_err() {
        return false;
    }
    if run.routine_owned {
        return true;
    }
    let parent = match &run.parent_session_id {
        Some(parent) if !parent.is_empty() => parent.clone(),
        _ => match runtime.resolve_parent_default() {
            Ok(parent) => parent,
            Err(_) => return false,
        },
    };
    let store = match open_store(runtime.data_dir()) {
        Ok(store) => store,
        Err(_) => return false,
    };
    match store.session(&parent) {
        Ok(Some(_)) => {}
        Ok(None) => return true,
        Err(_) => return false,
    }
    match transcript_has_tag(&store, &parent, &tag) {
        Ok(true) => return true,
        Ok(false) => {}
        Err(_) => return false,
    }
    if let Some(handler) = runtime.result_handler() {
        return handler(outcome, at, parent).await.is_ok();
    }
    store.append_messages(&parent, &[notice]).is_ok()
}
