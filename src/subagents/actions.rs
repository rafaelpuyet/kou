//! Actions of the delegate_task tool: start, send, tail, list and finish (stop alias).
use serde_json::Value;

use super::delivery::SUBAGENT_MESSAGE_NAME;
use super::lifecycle;
use super::runs::{SubagentRun, clear_subagent_run, save_subagent_run};
use super::runtime::{CancelToken, DelegateRuntime, DelegateScope};
use super::sessions::{
    SessionSpec, SessionView, clear_turn_checkpoint, count_sessions, create_session,
    delete_session, get_session, list_sessions, load_transcript, random_uuid, set_session_goal,
    set_session_profile,
};
use super::tools::{
    DELEGATE_TASK_MAX_CONTEXT_CHARS, DELEGATE_TASK_MAX_GOAL_CHARS, DelegateTaskResult,
};

pub(super) async fn handle(
    runtime: &DelegateRuntime,
    action: &str,
    input: &Value,
    scope: &DelegateScope,
) -> DelegateTaskResult {
    match action {
        "list" => list(runtime, action, scope),
        "start" => start(runtime, input, scope).await,
        "send" => send(runtime, input, scope).await,
        "tail" => tail(runtime, action, input, scope),
        "finish" | "stop" => finish(runtime, action, input, scope),
        other => failure(other, format!("unknown action: {other}")),
    }
}

fn failure(action: &str, message: impl Into<String>) -> DelegateTaskResult {
    DelegateTaskResult {
        action: action.to_owned(),
        error: Some(message.into()),
        ..DelegateTaskResult::default()
    }
}

fn field(input: &Value, key: &str) -> String {
    match input.get(key) {
        Some(Value::String(text)) => text.trim().to_owned(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        _ => String::new(),
    }
}

fn parse_profile(runtime: &DelegateRuntime, raw: &Value) -> Result<Option<String>, String> {
    let Value::String(text) = raw else {
        return Err("profile must be a string".to_owned());
    };
    let profile = text.trim();
    if profile.is_empty() {
        return Ok(None);
    }
    if let Some(resolver) = &runtime.inner.resolve_profile_id {
        return match resolver(profile) {
            Some(resolved) => Ok(Some(resolved)),
            None => Err(unknown_profile(runtime, profile)),
        };
    }
    if let Some(names) = runtime.current_profile_names() {
        return if names.iter().any(|name| name == profile) {
            Ok(Some(profile.to_owned()))
        } else {
            Err(unknown_profile(runtime, profile))
        };
    }
    Ok(Some(profile.to_owned()))
}

fn unknown_profile(runtime: &DelegateRuntime, profile: &str) -> String {
    let available = runtime
        .current_profile_names()
        .map(|names| names.join(", "))
        .filter(|names| !names.is_empty())
        .unwrap_or_else(|| "(none)".to_owned());
    format!("unknown model profile \"{profile}\". available: {available}")
}

async fn start(
    runtime: &DelegateRuntime,
    input: &Value,
    scope: &DelegateScope,
) -> DelegateTaskResult {
    let action = "start";
    let prompt = field(input, "prompt");
    if prompt.is_empty() {
        return failure(action, "prompt is required");
    }
    if prompt.chars().count() > DELEGATE_TASK_MAX_GOAL_CHARS {
        return failure(
            action,
            format!("prompt exceeds {DELEGATE_TASK_MAX_GOAL_CHARS} chars"),
        );
    }
    let context = field(input, "context");
    if context.chars().count() > DELEGATE_TASK_MAX_CONTEXT_CHARS {
        return failure(
            action,
            format!("context exceeds {DELEGATE_TASK_MAX_CONTEXT_CHARS} chars"),
        );
    }
    let goal_mode = input.get("goal").and_then(Value::as_bool) == Some(true);
    let raw_name = field(input, "name");
    let name = if raw_name.is_empty() {
        format!("session-{}", &random_uuid()[..8])
    } else {
        raw_name
    };
    let data_dir = runtime.data_dir();
    match count_sessions(data_dir) {
        Ok(count) if count >= runtime.inner.max_sessions => {
            return failure(
                action,
                format!(
                    "subagent limit reached ({} sessions)",
                    runtime.inner.max_sessions
                ),
            );
        }
        Ok(_) => {}
        Err(error) => return failure(action, error.to_string()),
    }
    let profile = match input.get("profile") {
        None => scope.profile.clone().filter(|value| !value.is_empty()),
        Some(raw) => match parse_profile(runtime, raw) {
            Ok(profile) => profile,
            Err(message) => return failure(action, message),
        },
    };
    let parent = match runtime.resolve_parent(scope, None) {
        Ok(parent) => parent,
        Err(error) => return failure(action, error.to_string()),
    };
    let id = random_uuid();
    let goal = if goal_mode {
        prompt.clone()
    } else {
        String::new()
    };
    let spec = SessionSpec::new(&id, &name)
        .with_goal(goal)
        .with_profile(profile)
        .with_owner(scope.owner.clone());
    let session = match create_session(data_dir, &spec) {
        Ok(session) => session,
        Err(error) => return failure(action, error.to_string()),
    };
    let routine_owned = scope.is_routine_owned();
    let run = if goal_mode {
        let first_task = if context.is_empty() {
            prompt.clone()
        } else {
            format!("Goal: {prompt}\n\nContext:\n{context}")
        };
        SubagentRun::goal(
            &session,
            &scope.owner,
            &parent,
            routine_owned,
            &prompt,
            &first_task,
        )
    } else {
        SubagentRun::normal(
            &session,
            &scope.owner,
            &parent,
            routine_owned,
            &prompt,
            &context,
        )
    };
    if let Err(error) = save_subagent_run(data_dir, &run) {
        return failure(action, error.to_string());
    }
    spawn(runtime, session, run, goal_mode, parent);
    DelegateTaskResult {
        action: action.to_owned(),
        id: Some(id.clone()),
        text: Some(format!("Started session {id} ({name}).")),
        ..DelegateTaskResult::default()
    }
}

fn spawn(
    runtime: &DelegateRuntime,
    session: super::sessions::AgentSession,
    run: SubagentRun,
    goal_mode: bool,
    parent: String,
) {
    let token = CancelToken::new();
    let runtime_clone = runtime.clone();
    let session_id = session.id.clone();
    let session_name = session.name.clone();
    let task_token = token.clone();
    let future = async move {
        if goal_mode {
            lifecycle::run_goal_session(&runtime_clone, session, run, false, task_token).await;
        } else {
            lifecycle::run_session(&runtime_clone, session, run, false, task_token).await;
        }
    };
    runtime.spawn_worker(session_id, session_name, parent, token, future);
}

async fn send(
    runtime: &DelegateRuntime,
    input: &Value,
    scope: &DelegateScope,
) -> DelegateTaskResult {
    let action = "send";
    let id = field(input, "sessionId");
    if id.is_empty() {
        return failure(action, "sessionId is required");
    }
    let data_dir = runtime.data_dir();
    let mut session = match get_session(data_dir, &id, &scope.owner) {
        Ok(Some(session)) => session,
        Ok(None) => return failure(action, format!("session {id} not found")),
        Err(error) => return failure(action, error.to_string()),
    };
    let prompt = field(input, "prompt");
    if prompt.is_empty() {
        return failure(action, "prompt is required");
    }
    if let Some(raw) = input.get("profile") {
        let next = match parse_profile(runtime, raw) {
            Ok(profile) => profile,
            Err(message) => return failure(action, message),
        };
        if let Err(error) = set_session_profile(data_dir, &id, next.as_deref().unwrap_or("")) {
            return failure(action, error.to_string());
        }
        session.profile = next;
    }
    let _ = clear_subagent_run(data_dir, &id, None);
    let _ = clear_turn_checkpoint(data_dir, &format!("session-{id}"), None);
    runtime.cancel_active(&id, "superseded by a new prompt");
    let parent = match runtime.resolve_parent(scope, None) {
        Ok(parent) => parent,
        Err(error) => return failure(action, error.to_string()),
    };
    let routine_owned = scope.is_routine_owned();
    let goal_mode = !session.goal.is_empty();
    let run = if goal_mode {
        if let Err(error) = set_session_goal(data_dir, &id, &prompt) {
            return failure(action, error.to_string());
        }
        session.goal = prompt.clone();
        SubagentRun::goal(
            &session,
            &scope.owner,
            &parent,
            routine_owned,
            &prompt,
            &prompt,
        )
    } else {
        SubagentRun::normal(&session, &scope.owner, &parent, routine_owned, &prompt, "")
    };
    if let Err(error) = save_subagent_run(data_dir, &run) {
        return failure(action, error.to_string());
    }
    spawn(runtime, session, run, goal_mode, parent);
    DelegateTaskResult {
        action: action.to_owned(),
        id: Some(id.clone()),
        text: Some(format!("Sent prompt to session {id}.")),
        ..DelegateTaskResult::default()
    }
}

fn list(runtime: &DelegateRuntime, action: &str, scope: &DelegateScope) -> DelegateTaskResult {
    match list_sessions(runtime.data_dir(), &scope.owner) {
        Ok(sessions) => DelegateTaskResult {
            action: action.to_owned(),
            sessions: Some(
                sessions
                    .iter()
                    .map(|session| {
                        SessionView::from_session(session, runtime.is_active(&session.id))
                    })
                    .collect(),
            ),
            ..DelegateTaskResult::default()
        },
        Err(error) => failure(action, error.to_string()),
    }
}

fn tail(
    runtime: &DelegateRuntime,
    action: &str,
    input: &Value,
    scope: &DelegateScope,
) -> DelegateTaskResult {
    let id = field(input, "sessionId");
    if id.is_empty() {
        return failure(action, "sessionId is required");
    }
    let data_dir = runtime.data_dir();
    match get_session(data_dir, &id, &scope.owner) {
        Ok(Some(_)) => {}
        Ok(None) => return failure(action, format!("session {id} not found")),
        Err(error) => return failure(action, error.to_string()),
    }
    let messages = match load_transcript(data_dir, &format!("session-{id}")) {
        Ok(messages) => messages,
        Err(error) => return failure(action, error),
    };
    let start = messages.len().saturating_sub(5);
    let text = messages[start..]
        .iter()
        .map(|message| {
            let body = if message.name.as_deref() == Some(SUBAGENT_MESSAGE_NAME) {
                message.content.clone()
            } else {
                message.content.chars().take(300).collect()
            };
            format!("[{}] {body}", message.role.as_str())
        })
        .collect::<Vec<_>>()
        .join("\n");
    DelegateTaskResult {
        action: action.to_owned(),
        id: Some(id),
        text: Some(if text.is_empty() {
            "(no output yet)".to_owned()
        } else {
            text
        }),
        ..DelegateTaskResult::default()
    }
}

fn finish(
    runtime: &DelegateRuntime,
    action: &str,
    input: &Value,
    scope: &DelegateScope,
) -> DelegateTaskResult {
    let id = field(input, "sessionId");
    if id.is_empty() {
        return failure(action, "sessionId is required");
    }
    let data_dir = runtime.data_dir();
    match get_session(data_dir, &id, &scope.owner) {
        Ok(Some(_)) => {}
        Ok(None) => return failure(action, format!("session {id} not found")),
        Err(error) => return failure(action, error.to_string()),
    }
    let _ = clear_subagent_run(data_dir, &id, None);
    let _ = clear_turn_checkpoint(data_dir, &format!("session-{id}"), None);
    runtime.cancel_active(&id, "session finished");
    match delete_session(data_dir, &id) {
        Ok(true) => DelegateTaskResult {
            action: action.to_owned(),
            id: Some(id.clone()),
            text: Some(format!("Session {id} deleted.")),
            ..DelegateTaskResult::default()
        },
        Ok(false) => DelegateTaskResult {
            action: action.to_owned(),
            id: Some(id.clone()),
            text: Some(format!("Session {id} not found.")),
            ..DelegateTaskResult::default()
        },
        Err(error) => failure(action, error.to_string()),
    }
}
