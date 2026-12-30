//! Images referenced by views: absolute path validation, extension allowlist, size cap and safe read.

use std::fmt;
use std::fs;
use std::path::Path;

use super::text::js_trim;

pub const MAX_VIEW_MEDIA_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewMedia {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewMediaError {
    pub status: u16,
    pub error: &'static str,
}

impl fmt::Display for ViewMediaError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.error)
    }
}

impl std::error::Error for ViewMediaError {}

fn image_type_for(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "avif" => Some("image/avif"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

#[cfg(windows)]
fn is_absolute_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    match bytes.first() {
        Some(b'/') | Some(b'\\') => true,
        Some(first) if first.is_ascii_alphabetic() => {
            bytes.get(1) == Some(&b':') && matches!(bytes.get(2), Some(b'/') | Some(b'\\'))
        }
        _ => false,
    }
}

#[cfg(not(windows))]
fn is_absolute_path(path: &str) -> bool {
    path.starts_with('/')
}

fn error(status: u16, message: &'static str) -> ViewMediaError {
    ViewMediaError {
        status,
        error: message,
    }
}

/// Reads an image referenced by a view from any absolute path on the owner's machine.
pub fn read_view_media(raw_path: &str) -> Result<ViewMedia, ViewMediaError> {
    let raw = js_trim(raw_path);
    if raw.is_empty() || !is_absolute_path(raw) {
        return Err(error(403, "path must be absolute"));
    }
    let path = Path::new(raw);
    let Some(content_type) = image_type_for(path) else {
        return Err(error(415, "only image files are allowed"));
    };
    let Ok(info) = fs::metadata(path) else {
        return Err(error(404, "file not found"));
    };
    if !info.is_file() {
        return Err(error(404, "file not found"));
    }
    if info.len() > MAX_VIEW_MEDIA_BYTES {
        return Err(error(413, "image exceeds 20 MB"));
    }
    let Ok(bytes) = fs::read(path) else {
        return Err(error(404, "file not found"));
    };
    if bytes.len() as u64 > MAX_VIEW_MEDIA_BYTES {
        return Err(error(413, "image exceeds 20 MB"));
    }
    Ok(ViewMedia {
        bytes,
        content_type,
    })
}
