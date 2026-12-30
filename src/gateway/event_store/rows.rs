//! Event row projection: how each stored event maps to the feed columns and the `pending` table.
use kou_protocol::PushEvent;
use rusqlite::{Connection, params};

use crate::storage::StorageError;

/// The stored reference an event points at, used to pair an event with its outcome.
fn reference(event: &PushEvent) -> Option<String> {
    match event {
        PushEvent::Reaction(event) => Some(event.message_id.to_string()),
        PushEvent::Payment(event) => Some(event.notice_id.to_string()),
        PushEvent::Notice(event) => event.params.as_ref().and_then(|params| {
            params.get("payment").map(|value| match value {
                kou_protocol::TextParam::Text(text) => text.clone(),
                kou_protocol::TextParam::Number(number) => number.to_string(),
            })
        }),
        PushEvent::QuestionDone(event) => event.question_id.map(|id| id.to_string()),
        PushEvent::Retry(event) => event.error_id.map(|id| id.to_string()),
        PushEvent::HandoffDone(event) => Some(event.handoff_id.clone()),
        PushEvent::User(event) => event.upload_id.clone(),
        PushEvent::TurnStatus(event) => {
            if matches!(event.state, kou_protocol::TurnState::Started) {
                event.source_message.clone()
            } else {
                None
            }
        }
        PushEvent::CallRequest(event) => Some(event.call_id.clone()),
        PushEvent::Call(event) => event.call_id.clone(),
        _ => push_call_id(event),
    }
}

fn push_call_id(event: &PushEvent) -> Option<String> {
    match event {
        PushEvent::Message(event) => event.call_id.clone(),
        PushEvent::Progress(event) => event.call_id.clone(),
        PushEvent::Approval(event) => event.call_id.clone(),
        PushEvent::Handoff(event) => event.call_id.clone(),
        PushEvent::View(event) => event.call_id.clone(),
        _ => None,
    }
}

/// The session an event belongs to, when it carries one.
pub fn event_session_id(event: &PushEvent) -> Option<&str> {
    match event {
        PushEvent::Message(event) => event.session_id.as_deref(),
        PushEvent::Notice(event) => event.session_id.as_deref(),
        PushEvent::CallRequest(event) => event.session_id.as_deref(),
        PushEvent::CallLive(event) => event.session_id.as_deref(),
        PushEvent::CallRequestDone(event) => event.session_id.as_deref(),
        PushEvent::Error(event) => event.session_id.as_deref(),
        PushEvent::Retry(event) => event.session_id.as_deref(),
        PushEvent::User(event) => event.session_id.as_deref(),
        PushEvent::Reaction(event) => event.session_id.as_deref(),
        PushEvent::Payment(event) => event.session_id.as_deref(),
        PushEvent::Progress(event) => event.session_id.as_deref(),
        PushEvent::TurnStatus(event) => event.session_id.as_deref(),
        PushEvent::Approval(event) => event.session_id.as_deref(),
        PushEvent::ApprovalDesign(event) => event.session_id.as_deref(),
        PushEvent::ApprovalDone(event) => event.session_id.as_deref(),
        PushEvent::Question(event) => event.session_id.as_deref(),
        PushEvent::QuestionDone(event) => event.session_id.as_deref(),
        PushEvent::Handoff(event) => event.session_id.as_deref(),
        PushEvent::HandoffDone(event) => event.session_id.as_deref(),
        PushEvent::View(event) => event.session_id.as_deref(),
        PushEvent::Call(event) => event.session_id.as_deref(),
        PushEvent::Subagents(event) => event.session_id.as_deref(),
        PushEvent::SessionsChanged(event) => event.session_id.as_deref(),
        PushEvent::Read(event) => event.session_id.as_deref(),
    }
}

pub fn event_kind(event: &PushEvent) -> &'static str {
    match event {
        PushEvent::Message(_) => "message",
        PushEvent::Notice(_) => "notice",
        PushEvent::CallRequest(_) => "call-request",
        PushEvent::CallLive(_) => "call-live",
        PushEvent::CallRequestDone(_) => "call-request-done",
        PushEvent::Error(_) => "error",
        PushEvent::Retry(_) => "retry",
        PushEvent::User(_) => "user",
        PushEvent::Reaction(_) => "reaction",
        PushEvent::Payment(_) => "payment",
        PushEvent::Progress(_) => "progress",
        PushEvent::TurnStatus(_) => "turn-status",
        PushEvent::Approval(_) => "approval",
        PushEvent::ApprovalDesign(_) => "approval-design",
        PushEvent::ApprovalDone(_) => "approval-done",
        PushEvent::Question(_) => "question",
        PushEvent::QuestionDone(_) => "question-done",
        PushEvent::Handoff(_) => "handoff",
        PushEvent::HandoffDone(_) => "handoff-done",
        PushEvent::View(_) => "view",
        PushEvent::Call(_) => "call",
        PushEvent::Subagents(_) => "subagents",
        PushEvent::SessionsChanged(_) => "sessions-changed",
        PushEvent::Read(_) => "read",
    }
}

/// The interaction a live event keeps open until its outcome arrives.
fn pending_key(event: &PushEvent) -> Option<(String, bool)> {
    match event {
        PushEvent::TurnStatus(event) => {
            let key = format!("turn:{}", event.turn_id);
            match event.state {
                kou_protocol::TurnState::Started => Some((key, false)),
                kou_protocol::TurnState::Running => None,
                _ => Some((key, true)),
            }
        }
        PushEvent::Approval(event) => Some((format!("approval:{}", event.request_id), false)),
        PushEvent::ApprovalDone(event) => Some((format!("approval:{}", event.request_id), true)),
        PushEvent::Handoff(event) => Some((format!("handoff:{}", event.handoff_id), false)),
        PushEvent::HandoffDone(event) => Some((format!("handoff:{}", event.handoff_id), true)),
        PushEvent::Question(event) => Some((format!("question:{}", event.id), false)),
        PushEvent::QuestionDone(event) => {
            event.question_id.map(|id| (format!("question:{id}"), true))
        }
        _ => None,
    }
}

pub(super) fn insert_event(db: &Connection, event: &PushEvent) -> Result<(), StorageError> {
    let body = serde_json::to_string(event)?;
    insert_event_json(db, event, &body)
}

pub(super) fn insert_event_json(
    db: &Connection,
    event: &PushEvent,
    body: &str,
) -> Result<(), StorageError> {
    db.execute(
        "INSERT INTO events(id, session, kind, ref, body) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            event.id(),
            event_session_id(event).unwrap_or(""),
            event_kind(event),
            reference(event),
            body
        ],
    )?;
    if let Some((key, closes)) = pending_key(event) {
        if closes {
            db.execute("DELETE FROM pending WHERE key = ?1", [key])?;
        } else {
            db.execute(
                "INSERT OR REPLACE INTO pending(key, id) VALUES (?1, ?2)",
                params![key, event.id()],
            )?;
        }
    }
    if let PushEvent::TurnStatus(status) = event
        && matches!(status.state, kou_protocol::TurnState::Started)
        && let Some(source) = status.source_message.as_deref()
        && let Some(id) = source.strip_prefix("push-")
    {
        db.execute(
            "DELETE FROM pending WHERE key = ?1",
            [format!("dispatch:{id}")],
        )?;
    }
    Ok(())
}

/// Rewrites the id of an event before it is stored; every variant keeps its own shape.
pub fn set_event_id(event: PushEvent, id: i64) -> PushEvent {
    match event {
        PushEvent::Message(mut event) => {
            event.id = id;
            PushEvent::Message(event)
        }
        PushEvent::Notice(mut event) => {
            event.id = id;
            PushEvent::Notice(event)
        }
        PushEvent::CallRequest(mut event) => {
            event.id = id;
            PushEvent::CallRequest(event)
        }
        PushEvent::CallLive(mut event) => {
            event.id = id;
            PushEvent::CallLive(event)
        }
        PushEvent::CallRequestDone(mut event) => {
            event.id = id;
            PushEvent::CallRequestDone(event)
        }
        PushEvent::Error(mut event) => {
            event.id = id;
            PushEvent::Error(event)
        }
        PushEvent::Retry(mut event) => {
            event.id = id;
            PushEvent::Retry(event)
        }
        PushEvent::User(mut event) => {
            event.id = id;
            PushEvent::User(event)
        }
        PushEvent::Reaction(mut event) => {
            event.id = id;
            PushEvent::Reaction(event)
        }
        PushEvent::Payment(mut event) => {
            event.id = id;
            PushEvent::Payment(event)
        }
        PushEvent::Progress(mut event) => {
            event.id = id;
            PushEvent::Progress(event)
        }
        PushEvent::TurnStatus(mut event) => {
            event.id = id;
            PushEvent::TurnStatus(event)
        }
        PushEvent::Approval(mut event) => {
            event.id = id;
            PushEvent::Approval(event)
        }
        PushEvent::ApprovalDesign(mut event) => {
            event.id = id;
            PushEvent::ApprovalDesign(event)
        }
        PushEvent::ApprovalDone(mut event) => {
            event.id = id;
            PushEvent::ApprovalDone(event)
        }
        PushEvent::Question(mut event) => {
            event.id = id;
            PushEvent::Question(event)
        }
        PushEvent::QuestionDone(mut event) => {
            event.id = id;
            PushEvent::QuestionDone(event)
        }
        PushEvent::Handoff(mut event) => {
            event.id = id;
            PushEvent::Handoff(event)
        }
        PushEvent::HandoffDone(mut event) => {
            event.id = id;
            PushEvent::HandoffDone(event)
        }
        PushEvent::View(mut event) => {
            event.id = id;
            PushEvent::View(event)
        }
        PushEvent::Call(mut event) => {
            event.id = id;
            PushEvent::Call(event)
        }
        PushEvent::Subagents(mut event) => {
            event.id = id;
            PushEvent::Subagents(event)
        }
        PushEvent::SessionsChanged(mut event) => {
            event.id = id;
            PushEvent::SessionsChanged(event)
        }
        PushEvent::Read(mut event) => {
            event.id = id;
            PushEvent::Read(event)
        }
    }
}
