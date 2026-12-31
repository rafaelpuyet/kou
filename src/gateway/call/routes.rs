//! HTTP call state and recording playback: `/call/status` and `/call/audio`.
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;

pub use super::call_upload::message_call;
use super::mono::mono_audio;
use super::recording::call_audio_path;
use crate::gateway::auth;
use crate::gateway::http;
use crate::gateway::router::{Shared, is_authorized, query_param};

/// Connects invitations and opened calls to the event feed, push and data directory.
pub fn configure_invites(state: &Shared) {
    super::notify::configure(state);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CallStatusBody {
    available: bool,
    busy: bool,
    ringing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    call_id: Option<String>,
}

pub async fn status(State(state): State<Shared>, headers: HeaderMap) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(device) = state.devices.authenticate(&auth::bearer(&headers)) else {
        return http::unauthorized();
    };
    let status = state.calls.status(&device);
    http::json(
        StatusCode::OK,
        CallStatusBody {
            available: status.available,
            busy: status.busy,
            ringing: status.ringing,
            call_id: status.call_id,
        },
    )
}

fn parse_range(header_value: Option<&str>, size: u64) -> Result<(u64, u64), ()> {
    let Some(header_value) = header_value else {
        return Ok((0, size.saturating_sub(1)));
    };
    let Some(spec) = header_value.strip_prefix("bytes=") else {
        return Err(());
    };
    let Some((start_raw, end_raw)) = spec.split_once('-') else {
        return Err(());
    };
    if size == 0 {
        return Err(());
    }
    if start_raw.is_empty() {
        let suffix: u64 = end_raw.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        return Ok((size.saturating_sub(suffix), size - 1));
    }
    let start: u64 = start_raw.parse().map_err(|_| ())?;
    let end = if end_raw.is_empty() {
        size - 1
    } else {
        end_raw.parse::<u64>().map_err(|_| ())?.min(size - 1)
    };
    if start >= size || start > end {
        return Err(());
    }
    Ok((start, end))
}

pub async fn audio(State(state): State<Shared>, headers: HeaderMap, uri: Uri) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let id = query_param(&uri, "id").unwrap_or_default();
    let Some(data_dir) = state.data_dir.clone() else {
        return http::error(StatusCode::NOT_FOUND, "Call recording unavailable");
    };
    let Some(path) = call_audio_path(&data_dir, &id) else {
        return http::error(StatusCode::NOT_FOUND, "Call recording unavailable");
    };
    let Ok(stored) = std::fs::read(&path) else {
        return http::error(StatusCode::NOT_FOUND, "Call recording unavailable");
    };
    let bytes = if query_param(&uri, "mono").as_deref() == Some("1") {
        mono_audio(&stored).unwrap_or(stored)
    } else {
        stored
    };
    let content_type = if path.extension().and_then(|value| value.to_str()) == Some("wav") {
        "audio/wav"
    } else {
        "audio/ogg"
    };
    let size = bytes.len() as u64;
    let range_header = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok());
    let Ok((start, end)) = parse_range(range_header, size) else {
        let mut response = (StatusCode::RANGE_NOT_SATISFIABLE, Body::empty()).into_response();
        if let Ok(value) = HeaderValue::from_str(&format!("bytes */{size}")) {
            response.headers_mut().insert(header::CONTENT_RANGE, value);
        }
        response
            .headers_mut()
            .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        return response;
    };
    let partial = range_header.is_some();
    let body = if size == 0 {
        Vec::new()
    } else {
        bytes[start as usize..=end as usize].to_vec()
    };
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = if partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private"));
    if let Ok(value) =
        HeaderValue::from_str(&(if size == 0 { 0 } else { end - start + 1 }).to_string())
    {
        headers.insert(header::CONTENT_LENGTH, value);
    }
    if partial && let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{size}")) {
        headers.insert(header::CONTENT_RANGE, value);
    }
    response
}
