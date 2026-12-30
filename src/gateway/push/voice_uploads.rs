//! Voice uploads: persisted receipt metadata, transcription and dispatch as a chat turn.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use kou_protocol::{Attachment, PushEvent, TodoAttachment, UserEvent};
use serde::{Deserialize, Serialize};

use super::messages::{restore_user_text, session_of};
use crate::gateway::devices::now_ms;
use crate::gateway::router::GatewayState;
use crate::gateway::scope::{default_session_id, resolve_session};
use crate::gateway::turn::TurnRequest;
use crate::session::{
    TranscriptMessage, TranscriptRole, TurnCheckpointStore, TurnOwner, create_turn_checkpoint_store,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceUploadMetadata {
    pub name: String,
    pub caption: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Attachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todo: Option<TodoAttachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

pub fn is_upload_id(value: &str) -> bool {
    kou_protocol::is_lower_hex_32(value)
}

pub fn voice_upload_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("push").join("voice-uploads")
}

pub fn voice_upload_path(data_dir: &Path, id: &str, name: &str) -> PathBuf {
    data_dir.join("inbox").join(format!("{id}-{name}"))
}

pub fn read_voice_upload(data_dir: &Path, id: &str) -> Option<VoiceUploadMetadata> {
    let text = fs::read_to_string(voice_upload_dir(data_dir).join(format!("{id}.json"))).ok()?;
    let metadata: VoiceUploadMetadata = serde_json::from_str(&text).ok()?;
    let name_ok = !metadata.name.is_empty()
        && metadata.name.chars().count() <= 80
        && metadata.name.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '_' | '.' | '-' | ' ')
        });
    let reply_ok = metadata.reply_to.is_none_or(|id| id > 0);
    (name_ok && reply_ok).then_some(metadata)
}

fn metadata_path(data_dir: &Path, id: &str) -> PathBuf {
    voice_upload_dir(data_dir).join(format!("{id}.json"))
}

fn existing_upload_path(state: &GatewayState, id: &str) -> Option<String> {
    let events = state.events.as_ref()?;
    let PushEvent::User(user) = events.user_upload(id).ok()?? else {
        return None;
    };
    if let Some(path) = user.attachment.as_ref().map(|item| item.path.clone()) {
        return Some(path);
    }
    if let Some(path) = user
        .attachments
        .as_ref()
        .and_then(|items| items.first())
        .map(|item| item.path.clone())
    {
        return Some(path);
    }
    restore_user_text(&user.text)
        .1
        .map(|attachment| attachment.path)
}

/// Stores the audio and its receipt, then starts transcription; a retried upload reuses the path.
#[allow(clippy::too_many_arguments)]
pub fn accept_voice_upload(
    state: &Arc<GatewayState>,
    id: &str,
    name: &str,
    caption: &str,
    bytes: &[u8],
    reply_to: Option<i64>,
    todo: Option<TodoAttachment>,
    session_id: Option<&str>,
    attachments: Option<Vec<Attachment>>,
) -> Result<String, String> {
    if let Some(path) = existing_upload_path(state, id) {
        return Ok(path);
    }
    let Some(data_dir) = state.data_dir.clone() else {
        return Err("channel has no agent".to_owned());
    };
    let pending = read_voice_upload(&data_dir, id);
    let stored_name = pending
        .as_ref()
        .map(|metadata| metadata.name.clone())
        .unwrap_or_else(|| name.to_owned());
    let path = voice_upload_path(&data_dir, id, &stored_name);
    if pending.is_none() {
        fs::create_dir_all(voice_upload_dir(&data_dir)).map_err(|error| error.to_string())?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        fs::write(&path, bytes).map_err(|error| error.to_string())?;
        let metadata = VoiceUploadMetadata {
            name: name.to_owned(),
            caption: caption.to_owned(),
            attachments,
            reply_to,
            todo,
            session_id: session_id.map(str::to_owned),
        };
        let text = serde_json::to_string(&metadata).map_err(|error| error.to_string())?;
        crate::atomic::write_atomic(&metadata_path(&data_dir, id), &text)
            .map_err(|error| error.to_string())?;
    }
    let runtime = state.push_runtime();
    spawn_voice_upload(state.clone(), runtime, id.to_owned());
    Ok(path.to_string_lossy().into_owned())
}

/// Resumes pending receipts found on disk after a restart.
pub fn resume_voice_uploads(state: &Arc<GatewayState>) {
    let Some(data_dir) = state.data_dir.clone() else {
        return;
    };
    let Ok(entries) = fs::read_dir(voice_upload_dir(&data_dir)) else {
        return;
    };
    let runtime = state.push_runtime();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let Some(id) = name.strip_suffix(".json") else {
            continue;
        };
        if is_upload_id(id) {
            spawn_voice_upload(state.clone(), runtime.clone(), id.to_owned());
        }
    }
}

pub fn spawn_voice_upload(state: Arc<GatewayState>, runtime: Arc<super::PushRuntime>, id: String) {
    if !runtime.active_uploads().insert(id.clone()) {
        return;
    }
    tokio::spawn(async move {
        process_voice_upload(&state, &runtime, &id).await;
        runtime.active_uploads().remove(&id);
    });
}

fn reply_target_valid(state: &GatewayState, id: i64) -> bool {
    let Some(events) = state.events.as_ref() else {
        return false;
    };
    matches!(
        events.event(id),
        Ok(Some(
            PushEvent::Message(_)
                | PushEvent::User(_)
                | PushEvent::Notice(_)
                | PushEvent::Question(_)
                | PushEvent::View(_)
                | PushEvent::Call(_)
                | PushEvent::Approval(_)
                | PushEvent::Error(_)
        ))
    )
}

pub async fn process_voice_upload(
    state: &Arc<GatewayState>,
    runtime: &Arc<super::PushRuntime>,
    id: &str,
) {
    let Some(data_dir) = state.data_dir.clone() else {
        return;
    };
    let Some(metadata) = read_voice_upload(&data_dir, id) else {
        return;
    };
    let Some(handler) = state.turn_runner.clone() else {
        return;
    };
    let Some(events) = state.events.clone() else {
        return;
    };
    let session_id = session_of(state, metadata.session_id.as_deref());
    let existing = events.user_upload(id).ok().flatten();
    let event_id = if let Some(PushEvent::User(user)) = existing {
        user.id
    } else {
        let path = voice_upload_path(&data_dir, id, &metadata.name);
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(_) => return,
        };
        let spoken = runtime.transcribe(&bytes, &metadata.name);
        let path_text = path.to_string_lossy().into_owned();
        let audio_text = audio_message(&path_text, spoken.as_deref(), &metadata.caption);
        let text = match metadata.attachments.as_ref().and_then(|list| list.first()) {
            Some(image) => format!("[file {} ({})] {}", image.path, image.mime, audio_text),
            None => audio_text,
        };
        let attachments = metadata.attachments.clone();
        let reply_to = metadata
            .reply_to
            .filter(|id| reply_target_valid(state, *id));
        let event = PushEvent::User(UserEvent {
            id: 0,
            at: now_ms(),
            session_id: Some(session_id.clone()),
            text: text.clone(),
            reply_to,
            todo: metadata.todo.clone(),
            attachment: None,
            attachments,
            upload_id: Some(id.to_owned()),
        });
        let Ok(id_event) = events.append_dispatch(event) else {
            return;
        };
        let default_id = default_session_id(state).unwrap_or_else(|_| session_id.clone());
        let _ = crate::gateway::read_state::read_by_writing(
            state,
            &events,
            &session_id,
            &default_id,
            id_event,
        );
        if let Some(sessions) = state.sessions.as_ref() {
            let _ = sessions.append_messages(
                &session_id,
                &[TranscriptMessage::new(TranscriptRole::User, text.clone())],
            );
        }
        let _ = fs::remove_file(metadata_path(&data_dir, id));
        id_event
    };
    let _ = fs::remove_file(metadata_path(&data_dir, id));
    let text = match events.event(event_id).ok().flatten() {
        Some(PushEvent::User(user)) => user.text,
        _ => return,
    };
    let reply_to = match events.event(event_id).ok().flatten() {
        Some(PushEvent::User(user)) => user.reply_to,
        _ => None,
    };
    let todo = match events.event(event_id).ok().flatten() {
        Some(PushEvent::User(user)) => user.todo,
        _ => None,
    };
    let Some(sessions) = state.sessions.clone() else {
        return;
    };
    if resolve_session(state, Some(&session_id)).is_err() {
        return;
    }
    let source = format!("push-{event_id}");
    if events.has_started_turn(&source).unwrap_or(false)
        || has_checkpoint_for_source(&data_dir, event_id)
    {
        return;
    }
    let turn = TurnRequest {
        session_id,
        text,
        user_message_id: event_id,
        reply_to,
        todo,
        retry: false,
        name: None,
        resume: None,
        voice: None,
        events,
        sessions,
    };
    runtime.turns().enqueue(state.clone(), handler, turn);
}

pub(crate) fn has_checkpoint_for_source(data_dir: &Path, event_id: i64) -> bool {
    let source = format!("push-{event_id}");
    create_turn_checkpoint_store(data_dir)
        .list(TurnOwner::Chat)
        .map(|checkpoints| {
            checkpoints.iter().any(|checkpoint| {
                checkpoint.id == source || checkpoint.message_id == Some(event_id)
            })
        })
        .unwrap_or(false)
}

pub fn audio_message(path: &str, spoken: Option<&str>, caption: &str) -> String {
    let suffix = if caption.is_empty() {
        String::new()
    } else {
        format!(" {caption}")
    };
    match spoken {
        Some(spoken) => format!("[audio {path} (transcribed)]: {spoken}{suffix}"),
        None => format!("[audio {path} (untranscribed)]{suffix}"),
    }
}
