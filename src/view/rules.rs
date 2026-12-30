//! View validation rules shared by widgets, routines and the gateway.

use std::sync::LazyLock;

pub use kou_protocol::ViewFormat;
use regex::Regex;

use super::text::{js_trim, js_trim_start, utf16_len};

pub const OWN_CARD: &str = "<!--own-card-->";

static LOCAL_FILE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)file://").expect("local file regex"));

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewInput {
    pub title: String,
    pub code: String,
}

/// Returns the reason for rejection, or `None` when the widget can be shown.
pub fn validate_view(input: &ViewInput) -> Option<String> {
    if js_trim(&input.title).is_empty() {
        return Some("title is empty".to_owned());
    }
    let code = js_trim(&input.code);
    if code.is_empty() {
        return Some("code is empty".to_owned());
    }
    let length = utf16_len(code);
    if length > 200_000 {
        return Some(format!("code exceeds 200000 characters ({length})"));
    }
    if LOCAL_FILE.is_match(code) {
        return Some("local file references are not available in widgets".to_owned());
    }
    None
}

pub fn view_format(code: &str) -> ViewFormat {
    if js_trim_start(code).starts_with("<svg") {
        ViewFormat::Svg
    } else {
        ViewFormat::Html
    }
}
