//! Boot recovery: resumed turns continue from their durable checkpoint and messages that
//! never started are dispatched again.
use std::collections::HashSet;
use std::sync::Arc;

use kou_protocol::{PushEvent, TodoAttachment};

use super::router::GatewayState;
use super::scope::default_session_id;
use super::turn::TurnRequest;
use crate::app::turn::TurnResume;
use crate::routine::NOTIFICATION_MESSAGE_NAME;
use crate::session::{
    TranscriptMessage, TranscriptRole, TurnCheckpoint, TurnCheckpointStore, TurnOwner,
    create_turn_checkpoint_store,
};

fn checkpoint_source(checkpoint: &TurnCheckpoint) -> String {
    if checkpoint.id.starts_with("push-") {
        return checkpoint.id.clone();
    }
    checkpoint
        .message_id
        .map(|id| format!("push-{id}"))
        .unwrap_or_else(|| checkpoint.id.clone())
}

fn checkpoint_message_id(checkpoint: &TurnCheckpoint) -> i64 {
    checkpoint.message_id.unwrap_or_else(|| {
        checkpoint
            .id
            .strip_prefix("push-")
            .and_then(|id| id.parse().ok())
            .unwrap_or(0)
    })
}

fn request_from_checkpoint(
    checkpoint: &TurnCheckpoint,
    session_id: String,
    events: Arc<super::event_store::EventStore>,
    sessions: Arc<crate::session::SessionStore>,
) -> TurnRequest {
    TurnRequest {
        session_id,
        text: checkpoint.text.clone(),
        user_message_id: checkpoint_message_id(checkpoint),
        reply_to: checkpoint.reply_to,
        todo: checkpoint.todo.as_ref().map(|todo| TodoAttachment {
            id: todo.id.clone(),
            title: todo.title.clone(),
            due: todo.due.clone(),
        }),
        retry: false,
        name: checkpoint.name.clone(),
        resume: TurnResume::from_checkpoint(checkpoint),
        voice: None,
        events,
        sessions,
    }
}

/// Resumes chat turns whose checkpoint survived a restart and dispatches waiting messages.
pub fn resume_active_turns(state: &Arc<GatewayState>) {
    let (Some(data_dir), Some(runner), Some(events), Some(sessions)) = (
        state.data_dir.clone(),
        state.turn_runner.clone(),
        state.events.clone(),
        state.sessions.clone(),
    ) else {
        return;
    };
    let store = create_turn_checkpoint_store(&data_dir);
    let Ok(checkpoints) = store.list(TurnOwner::Chat) else {
        return;
    };
    let resumed_sources: HashSet<String> = checkpoints.iter().map(checkpoint_source).collect();
    for checkpoint in &checkpoints {
        // The routines know whether that case still stands, and go on with it themselves.
        if checkpoint.name.as_deref() == Some(NOTIFICATION_MESSAGE_NAME) {
            continue;
        }
        let Ok(session_id) = sessions.resolve_session_id(Some(&checkpoint.session_id)) else {
            let _ = store.clear(&checkpoint.session_id, Some(&checkpoint.turn_id));
            continue;
        };
        let turn =
            request_from_checkpoint(checkpoint, session_id, events.clone(), sessions.clone());
        state
            .push_runtime()
            .turns()
            .enqueue(state.clone(), runner.clone(), turn);
    }
    let Ok(pending) = events.pending_dispatch_events() else {
        return;
    };
    for event in pending {
        let bytes = event.id();
        let source = format!("push-{bytes}");
        if resumed_sources.contains(&source) || events.has_started_turn(&source).unwrap_or(false) {
            let _ = events.mark_dispatched(bytes);
            continue;
        }
        let PushEvent::User(user) = event else {
            let _ = events.mark_dispatched(bytes);
            continue;
        };
        let raw_session = user
            .session_id
            .clone()
            .or_else(|| default_session_id(state).ok());
        let Some(raw_session) = raw_session else {
            let _ = events.mark_dispatched(bytes);
            continue;
        };
        let Ok(session_id) = sessions.resolve_session_id(Some(&raw_session)) else {
            let _ = events.mark_dispatched(bytes);
            continue;
        };
        let last_matches = sessions
            .load_transcript(&session_id)
            .ok()
            .and_then(|rows| rows.last().cloned())
            .is_some_and(|row| {
                row.role == TranscriptRole::User && row.content.trim() == user.text.trim()
            });
        if !last_matches {
            let _ = sessions.append_messages(
                &session_id,
                &[TranscriptMessage::new(
                    TranscriptRole::User,
                    user.text.clone(),
                )],
            );
        }
        let turn = TurnRequest {
            session_id,
            text: user.text,
            user_message_id: bytes,
            reply_to: user.reply_to,
            todo: user.todo,
            retry: false,
            name: None,
            resume: None,
            voice: None,
            events: events.clone(),
            sessions: sessions.clone(),
        };
        state
            .push_runtime()
            .turns()
            .enqueue(state.clone(), runner.clone(), turn);
    }
}
