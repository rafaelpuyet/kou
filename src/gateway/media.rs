//! Inbox uploads and media serving, including the ticket-scoped `/view/media`.
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::Response;
use kou_protocol::TicketScope;

use super::http;
use super::router::{GatewayState, is_authorized, query_pairs};

pub(crate) fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        match *byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(*byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

pub(crate) fn content_type_for(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "json" => "application/json",
        "pdf" => "application/pdf",
        "html" | "htm" => "text/html; charset=utf-8",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "webm" => "video/webm",
        "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                out.push(component.as_os_str());
            }
        }
    }
    out
}

fn absolute(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| normalize_path(path))
}

fn file_response(status: StatusCode, bytes: Vec<u8>, content_type: &str, cache: &str) -> Response {
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    if let Ok(value) = header::HeaderValue::from_str(content_type) {
        headers.insert(header::CONTENT_TYPE, value);
    }
    if let Ok(value) = header::HeaderValue::from_str(cache) {
        headers.insert(header::CACHE_CONTROL, value);
    }
    response
}

pub async fn upload(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response {
    super::uploads::upload(state, headers, uri, body).await
}

pub async fn media(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !is_authorized(&state, &headers) {
        return http::unauthorized();
    }
    let Some(data_dir) = &state.data_dir else {
        return http::error(StatusCode::NOT_FOUND, "not found");
    };
    let inbox = absolute(&data_dir.join("inbox"));
    let raw = query_pairs(&uri)
        .into_iter()
        .find_map(|(key, value)| (key == "path").then_some(value))
        .unwrap_or_default();
    if raw.trim().is_empty() {
        return http::error(StatusCode::FORBIDDEN, "outside the inbox");
    }
    let requested = Path::new(&raw);
    let resolved = if requested.is_absolute() {
        normalize_path(requested)
    } else {
        normalize_path(&inbox.join(requested))
    };
    if resolved != inbox && !resolved.starts_with(&inbox) {
        return http::error(StatusCode::FORBIDDEN, "outside the inbox");
    }
    let Ok(info) = fs::metadata(&resolved) else {
        return http::error(StatusCode::NOT_FOUND, "not found");
    };
    if !info.is_file() {
        return http::error(StatusCode::NOT_FOUND, "not found");
    }
    let Ok(bytes) = fs::read(&resolved) else {
        return http::error(StatusCode::NOT_FOUND, "not found");
    };
    let content_type = content_type_for(&resolved);
    let mut response = file_response(StatusCode::OK, bytes, content_type, "private, max-age=3600");
    if let Ok(value) = header::HeaderValue::from_str(&info.len().to_string()) {
        response.headers_mut().insert(header::CONTENT_LENGTH, value);
    }
    response
}

fn can_view_media(state: &GatewayState, headers: &HeaderMap, uri: &Uri) -> bool {
    if is_authorized(state, headers) {
        return true;
    }
    let pairs = query_pairs(uri);
    let value = |name: &str| {
        pairs
            .iter()
            .find_map(|(key, value)| (key == name).then_some(value.as_str()))
            .map(str::trim)
            .unwrap_or("")
    };
    let ticket = value("ticket");
    if !ticket.is_empty()
        && state
            .tickets
            .peek(ticket, TicketScope::ViewMedia)
            .is_some_and(|token| state.devices.authenticate(&token).is_some())
    {
        return true;
    }
    let legacy = value("token");
    !legacy.is_empty() && state.devices.authenticate(legacy).is_some()
}

pub async fn view_media(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !can_view_media(&state, &headers, &uri) {
        return http::unauthorized();
    }
    let raw = query_pairs(&uri)
        .into_iter()
        .find_map(|(key, value)| (key == "path").then_some(value))
        .unwrap_or_default();
    let media = match crate::view::media::read_view_media(&raw) {
        Ok(media) => media,
        Err(error) => {
            return http::error(
                StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                error.error,
            );
        }
    };
    let length = media.bytes.len();
    let mut response = file_response(
        StatusCode::OK,
        media.bytes,
        media.content_type,
        "private, max-age=3600",
    );
    let headers = response.headers_mut();
    if let Ok(value) = header::HeaderValue::from_str(&length.to_string()) {
        headers.insert(header::CONTENT_LENGTH, value);
    }
    headers.insert(
        "x-content-type-options",
        header::HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        header::HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'; sandbox"),
    );
    response
}
