//! `POST /compose`: an image plus optional caption and voice note, sent as a chat message.
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::{Attachment, PushEvent, UserEvent};
use rand::Rng;
use serde_json::json;

use super::http;
use super::multipart::parse_multipart;
use super::push::voice_uploads::accept_voice_upload;
use super::router::{GatewayState, is_authorized};
use super::scope::{default_session_id, resolve_session};
use super::uploads::{dispatch_turn, reply_target_valid, sanitize_todo};
use crate::session::{TranscriptMessage, TranscriptRole};

const COMPOSE_KEYS: [&str; 4] = ["sessionId", "text", "replyTo", "todo"];

fn random_hex(bytes: usize) -> String {
    let mut raw = vec![0u8; bytes];
    rand::rng().fill(raw.as_mut_slice());
    raw.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn too_large(limit: usize) -> Response {
    http::error(
        StatusCode::PAYLOAD_TOO_LARGE,
        http::TooLarge::new(limit, None).message,
    )
}

pub async fn compose(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let limit = http::MAX_UPLOAD + 1024 * 1024;
    if body.len() > limit {
        return too_large(limit);
    }
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let Some(parts) = parse_multipart(&content_type, &body) else {
        return http::error(StatusCode::BAD_REQUEST, "Expected multipart/form-data");
    };
    if state.turn_runner.is_none() {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "channel has no agent");
    }
    let mut seen = BTreeSet::new();
    let mut invalid = false;
    for part in &parts {
        let file = part.name == "image" || part.name == "audio";
        let is_file = part.filename.is_some();
        if !seen.insert(part.name.clone())
            || file != is_file
            || (!file && !COMPOSE_KEYS.contains(&part.name.as_str()))
        {
            invalid = true;
        }
    }
    if invalid {
        return http::invalid_request();
    }
    let form_text = |key: &str| -> String {
        parts
            .iter()
            .find(|part| part.name == key && part.filename.is_none())
            .map(|part| String::from_utf8_lossy(&part.data).into_owned())
            .unwrap_or_default()
    };
    let session_id = match resolve_session(&state, Some(form_text("sessionId").trim())) {
        Ok(id) => id,
        Err(response) => return response,
    };
    let text = form_text("text").trim().to_owned();
    if text.chars().count() > http::MAX_TEXT {
        return http::error(StatusCode::BAD_REQUEST, "text too long");
    }
    let reply_raw = form_text("replyTo").trim().to_owned();
    let reply_to = if reply_raw.is_empty() {
        None
    } else {
        match reply_raw.parse::<i64>() {
            Ok(value) if value > 0 => Some(value),
            _ => return http::invalid_request(),
        }
    };
    let todo_raw = form_text("todo");
    let todo = if todo_raw.is_empty() {
        None
    } else {
        match sanitize_todo(&todo_raw) {
            Some(todo) => Some(todo),
            None => return http::invalid_request(),
        }
    };
    let Some(image) = parts
        .iter()
        .find(|part| part.name == "image" && part.filename.is_some())
    else {
        return http::error(StatusCode::BAD_REQUEST, "image required");
    };
    if image.data.is_empty() {
        return http::error(StatusCode::BAD_REQUEST, "image required");
    }
    let audio = parts
        .iter()
        .find(|part| part.name == "audio" && part.filename.is_some())
        .filter(|part| !part.data.is_empty());
    let audio_size = audio.map(|part| part.data.len()).unwrap_or(0);
    if image.data.len() + audio_size > http::MAX_UPLOAD {
        return too_large(http::MAX_UPLOAD);
    }
    let image_name = http::upload_name(
        image.filename.as_deref().unwrap_or("capture.png"),
        "capture.png",
    );
    let image_mime = image
        .content_type
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| super::media::content_type_for(Path::new(&image_name)).to_owned())
        .to_ascii_lowercase();
    if !image_mime.starts_with("image/") {
        return http::error(StatusCode::BAD_REQUEST, "image required");
    }
    let audio_info = if let Some(audio) = audio {
        let name = http::upload_name(
            audio.filename.as_deref().unwrap_or("voice.wav"),
            "voice.wav",
        );
        let mime = audio
            .content_type
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| super::media::content_type_for(Path::new(&name)).to_owned())
            .to_ascii_lowercase();
        if !mime.starts_with("audio/") {
            return http::error(StatusCode::BAD_REQUEST, "invalid audio");
        }
        Some((name, mime, audio.data.clone()))
    } else {
        None
    };
    let Some(data_dir) = state.data_dir.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "channel has no agent");
    };
    let dir = data_dir.join("inbox");
    if let Err(error) = fs::create_dir_all(&dir) {
        return http::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let image_path = dir.join(format!("{}-{image_name}", random_hex(16)));
    if let Err(error) = fs::write(&image_path, &image.data) {
        return http::error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let image_path_text = image_path.to_string_lossy().into_owned();
    let media = format!(
        "/media?path={}",
        super::media::percent_encode(&image_path_text)
    );
    let attachments = vec![Attachment {
        path: image_path_text.clone(),
        mime: image_mime,
        name: image_name,
        bytes: None,
    }];
    let reply_to = reply_to.filter(|id| reply_target_valid(&state, *id));

    if let Some((audio_name, _, audio_bytes)) = audio_info {
        let id = random_hex(16);
        if let Err(message) = accept_voice_upload(
            &state,
            &id,
            &audio_name,
            &text,
            &audio_bytes,
            reply_to,
            todo,
            Some(&session_id),
            Some(attachments.clone()),
        ) {
            let status = if message == "channel has no agent" {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            return http::error(status, message);
        }
        return http::json(
            StatusCode::ACCEPTED,
            json!({
                "ok": true,
                "path": image_path_text,
                "media": media,
                "attachments": attachments,
            }),
        );
    }

    let event_text = format!(
        "[file {image_path_text} ({})]{}",
        attachments[0].mime,
        if text.is_empty() {
            String::new()
        } else {
            format!(" {text}")
        }
    );
    let Some(events) = state.events.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "events unavailable");
    };
    let event = PushEvent::User(UserEvent {
        id: 0,
        at: super::devices::now_ms(),
        session_id: Some(session_id.clone()),
        text: event_text.clone(),
        reply_to,
        todo,
        attachment: Some(attachments[0].clone()),
        attachments: Some(attachments.clone()),
        upload_id: None,
    });
    let event_id = match events.append_dispatch(event) {
        Ok(id) => id,
        Err(_) => return http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal"),
    };
    if let Ok(default_id) = default_session_id(&state) {
        let _ =
            super::read_state::read_by_writing(&state, &events, &session_id, &default_id, event_id);
    }
    if let Some(sessions) = state.sessions.as_ref()
        && sessions
            .append_messages(
                &session_id,
                &[TranscriptMessage::new(
                    TranscriptRole::User,
                    event_text.clone(),
                )],
            )
            .is_err()
    {
        return http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
    }
    tokio::spawn(async move {
        dispatch_turn(&state, event_id, session_id, event_text);
    });
    http::json(
        StatusCode::ACCEPTED,
        json!({
            "ok": true,
            "path": image_path_text,
            "media": media,
            "attachments": attachments,
        }),
    )
}
