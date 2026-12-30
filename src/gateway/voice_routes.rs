//! Voice preparation and test routes: synthesis, transcription and local model status.
use std::collections::BTreeMap;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::Response;
use kou_protocol::{VoicePrepareRequest, VoiceTestRequest, VoiceTestTranscribeRequest};
use serde_json::{Value, json};

use super::http;
use super::live::services_for_state;
use super::router::{GatewayState, is_authorized};
use crate::voice::dictation_protocol::decode_audio_base64;
use crate::voice::provisioning::VoicePrepareOptions;
use crate::voice::speak_types::SpeechFormat;
use crate::voice::voice_api::VoiceTestResult;

fn settings_value(settings: Option<BTreeMap<String, Value>>) -> Value {
    match settings {
        Some(map) => Value::Object(map.into_iter().collect()),
        None => json!({}),
    }
}

pub async fn prepare(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = services_for_state(&state) else {
        return http::unavailable(Some("voice preparation"));
    };
    let request: VoicePrepareRequest = match http::parse_body(&body, true) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let status = services.voice_handlers.prepare(VoicePrepareOptions {
        stt_model: request.stt_model,
        tts: request.tts,
    });
    http::json(StatusCode::OK, json!({ "ok": true, "models": status }))
}

pub async fn test_speak(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = services_for_state(&state) else {
        return http::unavailable(Some("voice test"));
    };
    let request: VoiceTestRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    if request.text.trim().is_empty() {
        return http::error(StatusCode::BAD_REQUEST, "text is required");
    }
    let draft = settings_value(request.settings);
    match services
        .voice_handlers
        .test_speak(&request.text, &draft)
        .await
    {
        VoiceTestResult::Ok { audio, format } => {
            let content_type = match format {
                SpeechFormat::Mp3 => "audio/mpeg",
                SpeechFormat::Wav => "audio/wav",
            };
            let length = audio.len();
            let mut response = Response::new(Body::from(audio));
            *response.status_mut() = StatusCode::OK;
            let headers = response.headers_mut();
            headers.insert(
                header::CONTENT_TYPE,
                header::HeaderValue::from_static(content_type),
            );
            headers.insert(
                header::CACHE_CONTROL,
                header::HeaderValue::from_static("no-store"),
            );
            if let Ok(value) = header::HeaderValue::from_str(&length.to_string()) {
                headers.insert(header::CONTENT_LENGTH, value);
            }
            response
        }
        VoiceTestResult::Failed { error } => http::json(
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({ "ok": false, "error": error }),
        ),
    }
}

pub async fn test_transcribe(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = services_for_state(&state) else {
        return http::unavailable(Some("transcription test"));
    };
    let request: VoiceTestTranscribeRequest =
        match http::parse_body_limited(&body, false, http::MAX_UPLOAD) {
            Ok(request) => request,
            Err(response) => return response,
        };
    let audio = match decode_audio_base64(&request.audio_base64) {
        Ok(audio) => audio,
        Err(message) => return http::error(StatusCode::BAD_REQUEST, message),
    };
    let filename = request.filename.unwrap_or_else(|| "test.wav".to_owned());
    let draft = settings_value(request.settings);
    let result = services
        .voice_handlers
        .test_transcribe(&audio, &filename, &draft)
        .await;
    http::json(StatusCode::OK, result)
}
