use serde::{Deserialize, Serialize};
use url::Url;

use super::detector::{DetectedField, RawField};

fn default_frame_shown() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameSnapshot {
    #[serde(default)]
    pub url: String,
    #[serde(default = "default_frame_shown")]
    pub shown: bool,
    #[serde(default)]
    pub parent: Option<usize>,
    #[serde(default)]
    pub fields: Vec<RawField>,
}

impl Default for FrameSnapshot {
    fn default() -> Self {
        FrameSnapshot {
            url: String::new(),
            shown: true,
            parent: None,
            fields: Vec::new(),
        }
    }
}

impl FrameSnapshot {
    pub fn page(url: impl Into<String>, fields: Vec<RawField>) -> Self {
        FrameSnapshot {
            url: url.into(),
            shown: true,
            parent: None,
            fields,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageSnapshot {
    #[serde(default)]
    pub frames: Vec<FrameSnapshot>,
}

impl PageSnapshot {
    pub fn single(url: impl Into<String>, fields: Vec<RawField>) -> Self {
        PageSnapshot {
            frames: vec![FrameSnapshot::page(url, fields)],
        }
    }

    pub fn url(&self) -> String {
        self.frames
            .first()
            .map(|frame| frame.url.clone())
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldTarget {
    pub frame: usize,
    pub field: DetectedField,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocatedFields {
    pub targets: Vec<FieldTarget>,
    pub receiver: Option<String>,
}

pub(crate) fn address_of(frames: &[FrameSnapshot], index: usize) -> String {
    let mut current = Some(index);
    let mut seen = 0usize;
    while let Some(position) = current {
        let Some(frame) = frames.get(position) else {
            return String::new();
        };
        if !frame.url.starts_with("about:") {
            return frame.url.clone();
        }
        current = frame.parent;
        seen += 1;
        if seen > frames.len() + 1 {
            break;
        }
    }
    String::new()
}

fn resolve_send(target: &str, base: &str) -> Option<String> {
    let trimmed = target.trim();
    if trimmed.is_empty() || trimmed.to_lowercase().starts_with("javascript:") {
        return None;
    }
    if let Ok(url) = Url::parse(trimmed) {
        return Some(url.to_string());
    }
    let base = Url::parse(base).ok()?;
    base.join(trimmed).ok().map(|url| url.to_string())
}

pub(crate) fn resolve_sends(field: &RawField, base: &str) -> Vec<String> {
    field
        .sends
        .iter()
        .filter_map(|target| resolve_send(target, base))
        .collect()
}

pub(crate) fn is_encrypted(address: &str) -> bool {
    let Ok(url) = Url::parse(address) else {
        return false;
    };
    if url.scheme() == "https" {
        return true;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if host == "localhost" || (host.ends_with(".localhost") && host.len() > ".localhost".len()) {
        return true;
    }
    if bare == "::1" {
        return true;
    }
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4
        && parts[0] == "127"
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

/// A router or a server at home rarely has a certificate, and its traffic stays there.
pub(crate) fn is_home(address: &str) -> bool {
    let Ok(url) = Url::parse(address) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() != 4
        || !parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return false;
    }
    let Ok(first) = parts[0].parse::<u8>() else {
        return false;
    };
    let Ok(second) = parts[1].parse::<u8>() else {
        return false;
    };
    matches!((first, second), (10, _) | (192, 168) | (172, 16..=31))
}
