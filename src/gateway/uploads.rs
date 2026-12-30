//! Inbox uploads: files and voice notes, with the deployed validation, limits and persistence.
use std::collections::BTreeSet;
use std::fs;
use std::sync::Arc;

use axum::body::Bytes;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use kou_protocol::{PushEvent, TodoAttachment, TodoRequest, UploadResponse, UserEvent};
use rand::Rng;
use serde_json::json;

use super::event_store::DeliveryAppend;
use super::http;
use super::push::voice_uploads::accept_voice_upload;
use super::router::{GatewayState, is_authorized, query_pairs};
use super::scope::{default_session_id, resolve_session};
use super::turn::TurnRequest;
use super::uploads_delivery::{prior_upload_path, upload_delivery_hash};
use crate::session::{TranscriptMessage, TranscriptRole};

const UPLOAD_KEYS: [&str; 7] = [
    "name",
    "caption",
    "uploadId",
    "deliveryId",
    "replyTo",
    "todo",
    "sessionId",
];

fn random_hex(bytes: usize) -> String {
    let mut raw = vec![0u8; bytes];
    rand::rng().fill(raw.as_mut_slice());
    raw.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn sanitize_todo(raw: &str) -> Option<TodoAttachment> {
    let request: TodoRequest = serde_json::from_str(raw).ok()?;
    let id = request.id.trim();
    let title = request.title.trim();
    if id.is_empty() || title.is_empty() {
        return None;
    }
    let due = request
        .due
        .as_deref()
        .map(str::trim)
        .filter(|due| !due.is_empty())
        .map(str::to_owned);
    Some(TodoAttachment {
        id: id.to_owned(),
        title: title.to_owned(),
        due,
    })
}

pub(crate) fn reply_target_valid(state: &GatewayState, id: i64) -> bool {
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

pub(crate) fn dispatch_turn(
    state: &Arc<GatewayState>,
    event_id: i64,
    session_id: String,
    text: String,
) {
    let Some(runner) = state.turn_runner.clone() else {
        return;
    };
    let (Some(events), Some(sessions)) = (state.events.clone(), state.sessions.clone()) else {
        return;
    };
    let (reply_to, todo) = match events.event(event_id).ok().flatten() {
        Some(PushEvent::User(user)) => (user.reply_to, user.todo),
        _ => (None, None),
    };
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
    state
        .push_runtime()
        .turns()
        .enqueue(state.clone(), runner, turn);
}

pub async fn upload(
    state: Arc<GatewayState>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let pairs = query_pairs(&uri);
    let mut seen = BTreeSet::new();
    for (key, _) in &pairs {
        if !UPLOAD_KEYS.contains(&key.as_str()) || !seen.insert(key.clone()) {
            return http::invalid_request();
        }
    }
    let query = kou_protocol::parse_upload_query(&pairs);
    if let Some(raw) = pairs
        .iter()
        .find_map(|(key, value)| (key == "replyTo").then_some(value.as_str()))
        && raw.trim().parse::<i64>().is_err()
    {
        return http::invalid_request();
    }
    if query.reply_to.is_some_and(|id| id <= 0) {
        return http::invalid_request();
    }
    if query
        .session_id
        .as_deref()
        .is_some_and(|id| id.trim().is_empty())
    {
        return http::invalid_request();
    }
    if let Some(delivery_id) = query.delivery_id.as_deref()
        && !kou_protocol::is_lower_hex_32(delivery_id)
    {
        return http::invalid_request();
    }
    let todo = match query.todo.as_deref() {
        Some(raw) => match sanitize_todo(raw) {
            Some(todo) => Some(todo),
            None => return http::invalid_request(),
        },
        None => None,
    };
    let name = http::upload_name(query.name.as_deref().unwrap_or("file"), "file");
    let mime = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/octet-stream")
        .trim()
        .to_owned();
    let audio = mime.to_ascii_lowercase().starts_with("audio/");
    let limit = if audio {
        http::MAX_AUDIO_UPLOAD
    } else {
        http::MAX_UPLOAD
    };
    if body.len() > limit {
        return http::error(
            StatusCode::PAYLOAD_TOO_LARGE,
            http::TooLarge::new(limit, None).message,
        );
    }
    if body.is_empty() {
        return http::error(StatusCode::BAD_REQUEST, "empty file");
    }
    let Some(data_dir) = state.data_dir.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "channel has no agent");
    };
    let caption = query.caption.as_deref().unwrap_or("").trim().to_owned();
    if caption.chars().count() > http::MAX_TEXT {
        return http::error(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("the message exceeds {} characters", http::MAX_TEXT),
        );
    }
    let session_id = match resolve_session(&state, query.session_id.as_deref()) {
        Ok(id) => id,
        Err(response) => return response,
    };
    if let Some(upload_id) = query.upload_id.as_deref()
        && (!kou_protocol::is_lower_hex_32(upload_id) || !audio)
    {
        return http::error(StatusCode::BAD_REQUEST, "invalid audio upload ID");
    }
    let dir = data_dir.join("inbox");
    if let Err(error) = fs::create_dir_all(&dir) {
        return http::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let reply_to = query.reply_to.filter(|id| reply_target_valid(&state, *id));
    let percent = |path: &str| super::media::percent_encode(path);

    if audio {
        let id = query
            .upload_id
            .clone()
            .or_else(|| query.delivery_id.clone())
            .unwrap_or_else(|| random_hex(16));
        let path = match accept_voice_upload(
            &state,
            &id,
            &name,
            &caption,
            &body,
            reply_to,
            todo,
            Some(&session_id),
            None,
        ) {
            Ok(path) => path,
            Err(message) if message == "channel has no agent" => {
                return http::error(StatusCode::SERVICE_UNAVAILABLE, message);
            }
            Err(message) => return http::error(StatusCode::INTERNAL_SERVER_ERROR, message),
        };
        let media = format!("/media?path={}", percent(&path));
        return http::json(
            StatusCode::ACCEPTED,
            UploadResponse {
                ok: true,
                path,
                media,
            },
        );
    }

    let delivery_hash = query.delivery_id.as_deref().map(|_| {
        upload_delivery_hash(
            &session_id,
            &name,
            &mime,
            &caption,
            query.reply_to,
            todo.as_ref(),
            &body,
        )
    });
    if let (Some(delivery_id), Some(hash)) = (query.delivery_id.as_deref(), delivery_hash.as_ref())
        && let Some(events) = state.events.as_ref()
    {
        let prior = events.delivery_hash(delivery_id).ok().flatten();
        match prior {
            Some(prior_hash) if prior_hash != *hash => {
                return http::error(StatusCode::CONFLICT, "delivery_id_conflict");
            }
            Some(_) => {
                let Some(existing) = prior_upload_path(events, delivery_id) else {
                    return http::error(StatusCode::CONFLICT, "delivery_id_conflict");
                };
                let media = format!("/media?path={}", percent(&existing));
                return http::json(
                    StatusCode::ACCEPTED,
                    UploadResponse {
                        ok: true,
                        path: existing,
                        media,
                    },
                );
            }
            None => {
                if matches!(events.user_upload(delivery_id), Ok(Some(_))) {
                    return http::error(StatusCode::CONFLICT, "delivery_id_conflict");
                }
            }
        }
    }
    let path = dir.join(format!("{}-{name}", random_hex(16)));
    if let Err(error) = fs::write(&path, &body) {
        return http::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let path_text = path.to_string_lossy().into_owned();
    let media = format!("/media?path={}", percent(&path_text));
    if let Some(events) = state.events.clone() {
        let text = format!(
            "[file {path_text} ({mime})]{}",
            if caption.is_empty() {
                String::new()
            } else {
                format!(" {caption}")
            }
        );
        let event = PushEvent::User(UserEvent {
            id: 0,
            at: super::devices::now_ms(),
            session_id: Some(session_id.clone()),
            text: text.clone(),
            reply_to,
            todo,
            attachment: None,
            attachments: None,
            upload_id: query.delivery_id.clone(),
        });
        let appended = match (query.delivery_id.as_deref(), delivery_hash.as_deref()) {
            (Some(delivery_id), Some(hash)) => {
                events.append_user_delivery(event, delivery_id, hash)
            }
            _ => events.append_dispatch(event).map(DeliveryAppend::Inserted),
        };
        let event_id = match appended {
            Ok(DeliveryAppend::Inserted(event_id)) => event_id,
            Ok(DeliveryAppend::Duplicate) => {
                let _ = fs::remove_file(&path);
                let Some(existing) = query
                    .delivery_id
                    .as_deref()
                    .and_then(|id| prior_upload_path(&events, id))
                else {
                    return http::error(StatusCode::CONFLICT, "delivery_id_conflict");
                };
                let media = format!("/media?path={}", percent(&existing));
                return http::json(
                    StatusCode::ACCEPTED,
                    UploadResponse {
                        ok: true,
                        path: existing,
                        media,
                    },
                );
            }
            Ok(DeliveryAppend::Conflict) => {
                let _ = fs::remove_file(&path);
                return http::error(StatusCode::CONFLICT, "delivery_id_conflict");
            }
            Err(_) => {
                let _ = fs::remove_file(&path);
                return http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
            }
        };
        if let Ok(default_id) = default_session_id(&state) {
            let _ = super::read_state::read_by_writing(
                &state,
                &events,
                &session_id,
                &default_id,
                event_id,
            );
        }
        if let Some(sessions) = state.sessions.as_ref() {
            let _ = sessions.append_messages(
                &session_id,
                &[TranscriptMessage::new(TranscriptRole::User, text.clone())],
            );
        }
        tokio::spawn(async move {
            dispatch_turn(&state, event_id, session_id, text);
        });
        if events.event(event_id).is_err() {
            return http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        }
    }
    http::json(
        StatusCode::ACCEPTED,
        UploadResponse {
            ok: true,
            path: path_text,
            media,
        },
    )
}

pub fn upload_error(message: &str) -> serde_json::Value {
    json!({ "error": message })
}
