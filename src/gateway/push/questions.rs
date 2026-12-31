//! Open clarification questions: creation, one/multiple answers, cancellation and expiry.
use std::sync::Arc;

use kou_protocol::{
    PushEvent, QuestionDoneEvent, QuestionEvent, QuestionGroup, TextParams, UserEvent,
};
use serde_json::{Map, Value};

use super::messages::{session_name, session_of, spawn_notify};
use crate::gateway::devices::now_ms;
use crate::gateway::event_store::EventStore;
use crate::gateway::router::GatewayState;
use crate::gateway::scope::default_session_id;
use crate::session::{TranscriptMessage, TranscriptRole};
use crate::storage::StorageError;

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct AskQuestion {
    pub question: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<QuestionGroup>>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct QuestionOutcome {
    pub status: &'static str,
    pub id: i64,
}

/// The configured question timeout in `gateway.questionTimeoutMs`; zero/absent means no expiry.
pub fn question_timeout_ms(state: &GatewayState) -> Option<i64> {
    let cwd = state.cwd.as_ref()?;
    let raw = crate::config::read_config_file(&cwd.join(crate::config::CONFIG_FILE)).ok()?;
    let value = raw
        .get("gateway")
        .and_then(Value::as_object)
        .and_then(|gateway| gateway.get("questionTimeoutMs"))
        .and_then(Value::as_f64)?;
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    Some(value as i64)
}

pub fn ask(
    state: &Arc<GatewayState>,
    request: AskQuestion,
    session_id: Option<&str>,
) -> Result<QuestionOutcome, String> {
    let events = state
        .events
        .clone()
        .ok_or_else(|| "events unavailable".to_owned())?;
    let runtime = state.push_runtime();
    let session = session_of(state, session_id);
    let already_pending = events
        .pending()
        .map_err(|error| error.to_string())?
        .iter()
        .any(|event| match event {
            PushEvent::Question(question) => question
                .session_id
                .as_deref()
                .map(|id| id == session)
                .unwrap_or_else(|| {
                    default_session_id(state)
                        .map(|default| default == session)
                        .unwrap_or(false)
                }),
            _ => false,
        });
    if already_pending {
        return Err("A question is already pending in this session".to_owned());
    }
    let expires_at = question_timeout_ms(state).map(|timeout| now_ms() + timeout);
    let options = request.options.unwrap_or_default();
    let event = QuestionEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(session.clone()),
        question: request.question.clone(),
        options,
        questions: request.questions,
        expires_at,
    };
    if !event.questions_are_valid() {
        return Err("questions must hold 1 to 5 entries".to_owned());
    }
    let id = events
        .append_new(PushEvent::Question(event.clone()))
        .map_err(|error| error.to_string())?;
    let mut stored = event;
    stored.id = id;
    let mut extra = Map::new();
    extra.insert("sessionId".to_owned(), Value::String(session.clone()));
    if let Some(expires_at) = expires_at {
        extra.insert("expiresAt".to_owned(), Value::Number(expires_at.into()));
    }
    super::messages::notify_unread(
        state,
        runtime.notify(state),
        &PushEvent::Question(stored.clone()),
        stored.question.clone(),
        "question",
        &session,
        extra.clone(),
    );
    if let Some(expires_at) = expires_at {
        let timeout = (expires_at - now_ms()).max(0) as u64;
        let state = state.clone();
        let runtime = runtime.clone();
        let session = session.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(timeout)).await;
            let Some(events) = state.events.clone() else {
                return;
            };
            if open_question(&events, id).is_some() {
                let _ = settle_question(&state, &runtime, &events, &stored, None, true);
            }
            let _ = session;
        });
    }
    Ok(QuestionOutcome {
        status: "pending",
        id,
    })
}

pub fn open_question(events: &EventStore, id: i64) -> Option<QuestionEvent> {
    events
        .pending()
        .ok()?
        .into_iter()
        .find_map(|event| match event {
            PushEvent::Question(question) if question.id == id => Some(question),
            _ => None,
        })
}

pub fn closed_question_answer(events: &EventStore, id: i64) -> Option<QuestionDoneEvent> {
    match events.by_reference("question-done", &id.to_string()).ok()? {
        Some(PushEvent::QuestionDone(done)) if done.answer.is_some() => Some(done),
        _ => None,
    }
}

/// Settles a question once: `answers == None` means cancellation/expiry.
pub fn settle_question(
    state: &Arc<GatewayState>,
    runtime: &Arc<super::PushRuntime>,
    events: &Arc<EventStore>,
    event: &QuestionEvent,
    answers: Option<Vec<String>>,
    expired: bool,
) -> Result<(), StorageError> {
    let session_id = event
        .session_id
        .clone()
        .unwrap_or_else(|| session_of(state, None));
    let answer = answers.as_ref().map(|list| {
        if list.len() == 1 {
            list[0].clone()
        } else {
            list.iter()
                .enumerate()
                .map(|(index, value)| format!("{}. {}", index + 1, value))
                .collect::<Vec<_>>()
                .join("\n")
        }
    });
    let done = QuestionDoneEvent {
        id: 0,
        session_id: Some(session_id.clone()),
        question_id: Some(event.id),
        answer: answer.clone(),
        expired: expired.then_some(true),
    };
    let done_id = events.append_new(PushEvent::QuestionDone(done))?;
    let mut extra = Map::new();
    extra.insert("sessionId".to_owned(), Value::String(session_id.clone()));
    extra.insert("questionId".to_owned(), Value::Number(event.id.into()));
    extra.insert("expired".to_owned(), Value::Bool(expired));
    let title = if answer.is_some() {
        "Question answered"
    } else if expired {
        "Question expired"
    } else {
        "Question cancelled"
    };
    spawn_notify(
        runtime.notify(state),
        state,
        title.to_owned(),
        done_id,
        "question-done",
        extra,
    );
    if let Some(list) = answers {
        let text = match &event.questions {
            Some(groups) => groups
                .iter()
                .zip(list.iter())
                .map(|(group, answer)| format!("{}\n{}", group.question, answer))
                .collect::<Vec<_>>()
                .join("\n\n"),
            None => format!(
                "{}\n{}",
                event.question,
                list.first().map(String::as_str).unwrap_or("")
            ),
        };
        let message = UserEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(session_id.clone()),
            text: text.clone(),
            reply_to: None,
            todo: None,
            attachment: None,
            attachments: None,
            upload_id: None,
        };
        let message_id = events.append_user_clarification(PushEvent::User(message), event.id)?;
        if let Some(sessions) = state.sessions.as_ref() {
            let _ = sessions.append_messages(
                &session_id,
                &[TranscriptMessage::new(TranscriptRole::User, text.clone())],
            );
        }
        crate::gateway::uploads::dispatch_turn(state, message_id, session_id.clone(), text);
    }
    let _ = session_name;
    Ok(())
}

/// The answers check shared by `/answer` and `/answer/audio`.
pub fn validate_answers(event: &QuestionEvent, answers: &[String]) -> Result<Vec<String>, String> {
    let expected = event.questions.as_ref().map(Vec::len).unwrap_or(1);
    let cleaned: Vec<String> = answers
        .iter()
        .map(|answer| answer.trim().to_owned())
        .collect();
    if cleaned.len() != expected
        || cleaned.iter().any(|answer| answer.is_empty())
        || cleaned.join("\n").chars().count() > crate::gateway::http::MAX_TEXT
    {
        return Err(
            "Expected one non-empty answer per question within the message limit".to_owned(),
        );
    }
    Ok(cleaned)
}

pub fn question_params(event: &QuestionEvent) -> Option<TextParams> {
    let _ = event;
    None
}
