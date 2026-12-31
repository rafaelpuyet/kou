//! `POST /answer/audio`: transcribes a spoken answer to an open question.
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use serde_json::json;

use super::questions::{closed_question_answer, open_question, settle_question};
use crate::gateway::http;
use crate::gateway::router::{GatewayState, is_authorized};

fn wav_name_valid(name: &str) -> bool {
    let Some(stem) = name
        .strip_suffix(".wav")
        .or_else(|| name.strip_suffix(".WAV"))
    else {
        return false;
    };
    !stem.is_empty()
        && stem.chars().count() <= 76
        && name.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '_' | '.' | ' ' | '-')
        })
}

pub async fn answer_audio(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let pairs = crate::gateway::router::query_pairs(&uri);
    let id_raw = pairs
        .iter()
        .find_map(|(key, value)| (key == "id").then_some(value.as_str()))
        .unwrap_or("");
    let name = pairs
        .iter()
        .find_map(|(key, value)| (key == "name").then_some(value.as_str()));
    let id = id_raw.trim().parse::<i64>().ok();
    let Some(id) = id.filter(|value| *value > 0) else {
        return http::error(
            StatusCode::BAD_REQUEST,
            "Expected a question id and a WAV filename",
        );
    };
    let Some(name) = name.filter(|name| wav_name_valid(name)) else {
        return http::error(
            StatusCode::BAD_REQUEST,
            "Expected a question id and a WAV filename",
        );
    };
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if content_type != "audio/wav" {
        return http::error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Expected audio/wav");
    }
    let Some(events) = state.events.clone() else {
        return http::error(StatusCode::SERVICE_UNAVAILABLE, "events unavailable");
    };
    let runtime = state.push_runtime();
    if let Some(done) = closed_question_answer(&events, id)
        && let Some(answer) = done.answer
    {
        return http::json(StatusCode::OK, json!({ "ok": true, "answer": answer }));
    }
    let Some(original) = open_question(&events, id) else {
        return http::error(StatusCode::NOT_FOUND, "No pending question with that id");
    };
    if original.questions.as_ref().map(Vec::len).unwrap_or(1) > 1 {
        return http::error(
            StatusCode::BAD_REQUEST,
            "Complete all questions before sending",
        );
    }
    if body.len() > http::MAX_AUDIO_UPLOAD {
        return http::error(
            StatusCode::PAYLOAD_TOO_LARGE,
            http::TooLarge::new(http::MAX_AUDIO_UPLOAD, None).message,
        );
    }
    if body.is_empty() {
        return http::error(StatusCode::BAD_REQUEST, "Empty audio");
    }
    let Some(pending) = open_question(&events, id) else {
        return http::error(StatusCode::NOT_FOUND, "No pending question with that id");
    };
    let answer = runtime.transcribe(&body, name);
    if open_question(&events, id).is_none() {
        return http::error(StatusCode::NOT_FOUND, "No pending question with that id");
    }
    let Some(answer) = answer.filter(|answer| answer.chars().count() <= http::MAX_TEXT) else {
        return http::error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Could not transcribe a usable answer",
        );
    };
    if settle_question(
        &state,
        &runtime,
        &events,
        &pending,
        Some(vec![answer.clone()]),
        false,
    )
    .is_err()
    {
        return http::error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
    }
    http::json(StatusCode::OK, json!({ "ok": true, "answer": answer }))
}
