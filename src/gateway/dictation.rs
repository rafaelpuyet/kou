//! Global dictation routes: prepare, release, transcribe, foreground, focus and type.
use std::convert::Infallible;
use std::future::Future;
use std::sync::Arc;
use std::time::Instant;

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::header::{CONTENT_TYPE, HeaderValue};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use kou_protocol::{DictationFocusRequest, DictationTranscribeRequest, DictationTypeRequest};
use serde::Serialize;
use serde_json::json;

use super::http;
use super::live::services_for_state;
use super::router::{GatewayState, is_authorized};
use crate::voice::abort::AbortSignal;
use crate::voice::dictation::{DictationTranscribeOptions, DictationTypeOptions};
use crate::voice::dictation_protocol::decode_audio_base64;

/// Aborts the signal when the request future is dropped before the work finishes.
struct CancelOnDrop {
    signal: AbortSignal,
    armed: bool,
}

impl CancelOnDrop {
    fn new(signal: AbortSignal) -> Self {
        Self {
            signal,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if self.armed {
            self.signal.abort();
        }
    }
}

/// Runs the work inside the response body so hyper notices a closed connection while it waits.
fn streamed_json<F, T>(work: F) -> Response
where
    F: Future<Output = T> + Send + 'static,
    T: Serialize,
{
    let body = Body::from_stream(futures_util::stream::once(async move {
        let value = work.await;
        let bytes = serde_json::to_vec(&value).unwrap_or_default();
        Ok::<Bytes, Infallible>(Bytes::from(bytes))
    }));
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::OK;
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

pub async fn prepare(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = services_for_state(&state) else {
        return http::unavailable(Some("dictation"));
    };
    http::json(StatusCode::OK, services.dictation.prepare())
}

pub async fn release(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = services_for_state(&state) else {
        return http::unavailable(Some("dictation"));
    };
    http::json(StatusCode::OK, services.dictation.release())
}

pub async fn foreground(State(state): State<Arc<GatewayState>>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = services_for_state(&state) else {
        return http::unavailable(Some("dictation"));
    };
    let window = services
        .dictation
        .foreground()
        .filter(|window| *window > 0)
        .map(|window| json!(window))
        .unwrap_or(serde_json::Value::Null);
    http::json(StatusCode::OK, json!({ "ok": true, "window": window }))
}

pub async fn transcribe(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = services_for_state(&state) else {
        return http::unavailable(Some("dictation"));
    };
    let request: DictationTranscribeRequest =
        match http::parse_body_limited(&body, false, http::MAX_UPLOAD) {
            Ok(request) => request,
            Err(response) => return response,
        };
    let audio = match decode_audio_base64(&request.audio_base64) {
        Ok(audio) => audio,
        Err(message) => return http::error(StatusCode::BAD_REQUEST, message),
    };
    let filename = request
        .filename
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("dictation.wav")
        .to_owned();
    let signal = AbortSignal::new();
    let mut cancel = CancelOnDrop::new(signal.clone());
    let options = DictationTranscribeOptions {
        preview: request.preview.unwrap_or(false),
        signal: Some(signal),
    };
    let dictation = services.dictation.clone();
    streamed_json(async move {
        let started = Instant::now();
        let bytes = audio.len();
        let preview = options.preview;
        let result = dictation.transcribe(audio, &filename, options).await;
        if !preview {
            crate::log_info!(
                "[dictation] transcribe {}ms ({bytes}B)",
                started.elapsed().as_millis()
            );
        }
        cancel.disarm();
        result
    })
}

pub async fn focus(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = services_for_state(&state) else {
        return http::unavailable(Some("dictation"));
    };
    let request: DictationFocusRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    if request.window <= 0 {
        return http::invalid_request();
    }
    let focused = services.dictation.focus(request.window as u64).await;
    http::json(
        StatusCode::OK,
        crate::voice::dictation_protocol::focus_result_json(focused),
    )
}

pub async fn type_text(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(services) = services_for_state(&state) else {
        return http::unavailable(Some("dictation"));
    };
    let request: DictationTypeRequest = match http::parse_body(&body, false) {
        Ok(request) => request,
        Err(response) => return response,
    };
    if request.text.trim().is_empty() {
        return http::error(StatusCode::BAD_REQUEST, "text is required");
    }
    if request.window.is_some_and(|window| window <= 0) {
        return http::invalid_request();
    }
    let signal = AbortSignal::new();
    let mut cancel = CancelOnDrop::new(signal.clone());
    let options = DictationTypeOptions {
        continuation: request.continuation.unwrap_or(false),
        window: request.window.map(|window| window as u64),
        signal: Some(signal),
    };
    let text = request.text;
    let dictation = services.dictation.clone();
    streamed_json(async move {
        let started = Instant::now();
        let result = dictation.type_text(&text, options).await;
        crate::log_info!(
            "[dictation] insertion ended after {}ms ({} chars)",
            started.elapsed().as_millis(),
            text.chars().count()
        );
        cancel.disarm();
        result
    })
}
