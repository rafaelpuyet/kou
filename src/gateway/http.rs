//! Request and response helpers shared by every route: the body limits, the two error bodies
//! and the attachment marker the product's channels already use.
use axum::Json;
use axum::http::{HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use kou_protocol::ErrorResponse;
use serde::Serialize;
use serde::de::DeserializeOwned;

/// Small JSON bodies: a message, a ticket request, one answer.
pub const MAX_BODY: usize = 1_000_000;
/// A file can be large; text cannot.
pub const MAX_UPLOAD: usize = 50 * 1024 * 1024;
/// A long voice note fits whole: transcription splits it into chunks.
pub const MAX_AUDIO_UPLOAD: usize = 256 * 1024 * 1024;
/// What is typed from the phone fits in a message, not in a document.
pub const MAX_TEXT: usize = 32_000;

/// The error answer for a body over its limit. The status is always 413.
#[derive(Debug)]
pub struct TooLarge {
    pub message: String,
}

impl TooLarge {
    pub fn new(limit: usize, text: Option<&str>) -> Self {
        let message = text
            .map(str::to_owned)
            .unwrap_or_else(|| format!("the file exceeds {} MB", (limit / (1024 * 1024)).max(1)));
        TooLarge { message }
    }
}

pub fn json<T: Serialize>(status: StatusCode, body: T) -> Response {
    (status, Json(body)).into_response()
}

pub fn error(status: StatusCode, message: impl Into<String>) -> Response {
    json(
        status,
        ErrorResponse {
            error: message.into(),
            code: None,
        },
    )
}

/// `{ "error": "invalid_request" }`: a body that parsed but did not match its shape.
pub fn invalid_request() -> Response {
    error(StatusCode::BAD_REQUEST, "invalid_request")
}

/// A body that is not JSON at all answers with its own sentence, as the clients expect.
pub fn invalid_json() -> Response {
    error(StatusCode::BAD_REQUEST, "Invalid JSON")
}

pub fn unauthorized() -> Response {
    error(StatusCode::UNAUTHORIZED, "unauthorized")
}

/// Parses a JSON body with the deployed size and error contract. An empty body counts as `{}`
/// only where the route accepts it; otherwise it is not JSON.
pub fn parse_body<T: DeserializeOwned>(body: &[u8], empty_is_object: bool) -> Result<T, Response> {
    parse_body_limited(body, empty_is_object, MAX_BODY)
}

pub fn parse_body_limited<T: DeserializeOwned>(
    body: &[u8],
    empty_is_object: bool,
    limit: usize,
) -> Result<T, Response> {
    if body.len() > limit {
        return Err(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "the request is too large",
        ));
    }
    let text = std::str::from_utf8(body).map_err(|_| invalid_json())?;
    let value = if text.trim().is_empty() {
        if empty_is_object {
            serde_json::json!({})
        } else {
            return Err(invalid_json());
        }
    } else {
        serde_json::from_str(text).map_err(|_| invalid_json())?
    };
    serde_json::from_value(value).map_err(|_| invalid_request())
}

pub fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "not found")
}

pub fn unavailable(what: Option<&str>) -> Response {
    let subject = what.map(|what| format!("{what} is ")).unwrap_or_default();
    error(
        StatusCode::NOT_FOUND,
        format!("{subject}not available on this instance"),
    )
}

pub fn html(body: String) -> Response {
    let mut response = (StatusCode::OK, body).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

static MEDIA_RE: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"\bMEDIA:(\S+)").expect("media regex"));

/// The attachment marker of the product's other channels: `MEDIA:/path/to/file`.
pub fn media_paths(text: &str) -> Vec<String> {
    MEDIA_RE
        .captures_iter(text)
        .filter_map(|capture| capture.get(1).map(|matched| matched.as_str().to_owned()))
        .collect()
}

/// Removes the marker from the text: the person reads the message, not the path.
pub fn strip_media(text: &str) -> String {
    let removed = MEDIA_RE.replace_all(text, "");
    let trimmed = removed
        .split('\n')
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n");
    let mut out = String::with_capacity(trimmed.len());
    let mut newlines = 0;
    for character in trimmed.chars() {
        if character == '\n' {
            newlines += 1;
            if newlines > 2 {
                continue;
            }
        } else {
            newlines = 0;
        }
        out.push(character);
    }
    out.trim().to_owned()
}

/// Names a stored upload: punctuation that reaches the file system is replaced, and the tail
/// keeps the extension the client sent.
/// A JSON body, or the sentence the clients already receive. An empty body counts as `{}`.
pub fn parse_json<T: DeserializeOwned>(body: &[u8]) -> Result<T, Response> {
    let text = std::str::from_utf8(body).map_err(|_| invalid_json())?;
    let value = if text.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(text).map_err(|_| invalid_json())?
    };
    serde_json::from_value(value).map_err(|_| invalid_request())
}

pub fn random_ticket() -> String {
    use base64::Engine;
    use rand::Rng;
    let mut bytes = [0u8; 24];
    let mut rng = rand::rng();
    for byte in &mut bytes {
        *byte = rng.random();
    }
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Reads one query parameter without a schema per route.
pub fn query_param(uri: &Uri, name: &str) -> Option<String> {
    query_pairs(uri)
        .into_iter()
        .find_map(|(key, value)| (key == name).then_some(value))
}

pub fn query_pairs(uri: &Uri) -> Vec<(String, String)> {
    uri.query()
        .map(|query| {
            query
                .split('&')
                .map(|pair| {
                    let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
                    (percent_decode(key), percent_decode(value))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(byte) => {
                        out.push(byte);
                        index += 3;
                    }
                    Err(_) => {
                        out.push(bytes[index]);
                        index += 1;
                    }
                }
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn upload_name(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        fallback.to_owned()
    } else {
        cleaned
            .chars()
            .skip(cleaned.chars().count().saturating_sub(80))
            .collect()
    }
}
