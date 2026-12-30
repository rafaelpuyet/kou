//! Event emission for a turn: status phases, messages, progress, notices and errors.
use std::path::Path;

use kou_protocol::{
    Attachment, ErrorEvent, ProgressEvent, ProgressOutcome, PushEvent, PushMessageEvent, TurnPhase,
    TurnState, TurnStatusEvent, ViewEvent, ViewFormat,
};

use crate::gateway::devices::now_ms;
use crate::gateway::turn::TurnRequest;
use crate::session::media_type;

use super::errors::TurnFailure;

pub fn turn_status(
    turn: &TurnRequest,
    turn_id: &str,
    state: TurnState,
    phase: Option<TurnPhase>,
    detail: Option<String>,
    source_message: Option<String>,
    reason: Option<String>,
) -> Result<i64, crate::storage::StorageError> {
    turn.emit(PushEvent::TurnStatus(TurnStatusEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(turn.session_id.clone()),
        turn_id: turn_id.to_owned(),
        state,
        phase,
        detail,
        source_message,
        reason,
    }))
}

pub fn phase(
    turn: &TurnRequest,
    turn_id: &str,
    phase: TurnPhase,
    detail: Option<&str>,
) -> Result<i64, crate::storage::StorageError> {
    turn_status(
        turn,
        turn_id,
        TurnState::Running,
        Some(phase),
        detail.map(str::to_owned),
        None,
        None,
    )
}

pub fn error(
    turn: &TurnRequest,
    turn_id: &str,
    failure: &TurnFailure,
) -> Result<i64, crate::storage::StorageError> {
    let _ = turn_id;
    let reason = match failure.inactivity_ms {
        Some(_) => "The turn went inactive and was cut.".to_owned(),
        None => failure.message.clone(),
    };
    let info = crate::gateway::push::turn_error::classify_turn_error_parts(failure.code, &reason);
    turn.emit(PushEvent::Error(ErrorEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(turn.session_id.clone()),
        code: info.code,
        message: info.message,
        retryable: info.retryable,
        profile_failure: failure.profile_failure.then_some(true),
        actions: info.actions,
        user_message_id: Some(turn.user_message_id),
    }))
}

pub fn progress(
    turn: &TurnRequest,
    tool: &str,
    detail: &str,
    outcome: Option<ProgressOutcome>,
) -> Result<i64, crate::storage::StorageError> {
    turn.emit(PushEvent::Progress(ProgressEvent {
        id: 0,
        outcome,
        at: now_ms(),
        session_id: Some(turn.session_id.clone()),
        call_id: None,
        tool: tool.to_owned(),
        detail: detail.to_owned(),
    }))
}

fn attachment(path: &str) -> Attachment {
    let name = Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_owned)
        .unwrap_or_else(|| path.to_owned());
    let bytes = std::fs::metadata(path).ok().map(|metadata| metadata.len());
    Attachment {
        path: path.to_owned(),
        mime: media_type(path),
        name,
        bytes,
    }
}

pub fn message(
    turn: &TurnRequest,
    text: &str,
    media: &[String],
    reply_to: Option<u64>,
) -> Result<i64, crate::storage::StorageError> {
    let attachments: Vec<Attachment> = media.iter().map(|path| attachment(path)).collect();
    let attachment = attachments.first().cloned();
    let attachments = (attachments.len() > 1).then_some(attachments);
    turn.emit(PushEvent::Message(PushMessageEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(turn.session_id.clone()),
        call_id: None,
        text: text.to_owned(),
        reply_to: reply_to.map(|id| id as i64),
        buttons: None,
        attachment,
        attachments,
    }))
}

/// Stores a widget view in the chat feed. Chat turns have no push service, so only gateway
/// callers with one wake phones; the event still travels through pending and history.
pub fn view(
    turn: &TurnRequest,
    title: String,
    code: String,
    format: ViewFormat,
) -> Result<i64, crate::storage::StorageError> {
    turn.emit(PushEvent::View(ViewEvent {
        id: 0,
        at: now_ms(),
        session_id: Some(turn.session_id.clone()),
        call_id: None,
        view_id: crate::subagents::sessions::random_uuid(),
        title,
        code,
        format,
    }))
}

pub fn reaction(
    turn: &TurnRequest,
    message_id: u64,
    emoji: &str,
) -> Result<i64, crate::storage::StorageError> {
    turn.emit(PushEvent::Reaction(kou_protocol::ReactionEvent {
        id: 0,
        at: Some(now_ms().max(0) as u64),
        session_id: Some(turn.session_id.clone()),
        message_id: message_id as i64,
        emoji: emoji.to_owned(),
    }))
}
