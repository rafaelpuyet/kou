//! Tolerant reads for connectors: locate a file, parse JSON, read a token expiry.

use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Map, Value};

/// The first existing file from a list of paths relative to home.
pub fn first_existing(home: &Path, relatives: &[&str]) -> Option<PathBuf> {
    relatives
        .iter()
        .map(|relative| home.join(relative))
        .find(|path| path.exists())
}

/// The file's JSON object, or `None` if unreadable or not an object.
pub fn read_json(path: &Path) -> Option<Map<String, Value>> {
    let raw = fs::read_to_string(path).ok()?;
    match serde_json::from_str::<Value>(&raw).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

/// A JWT token's expiry, in ISO. `None` if unreadable.
pub fn jwt_expiry(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    let trimmed = payload.trim_end_matches('=');
    let decoded = URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| URL_SAFE.decode(payload))
        .or_else(|_| STANDARD.decode(payload))
        .ok()?;
    let value: Value = serde_json::from_slice(&decoded).ok()?;
    let exp = value.get("exp")?.as_f64()?;
    if !exp.is_finite() {
        return None;
    }
    let millis = (exp * 1000.0) as i64;
    iso_from_millis(millis)
}

pub fn iso_from_millis(millis: i64) -> Option<String> {
    DateTime::<Utc>::from_timestamp_millis(millis)
        .map(|moment| moment.to_rfc3339_opts(SecondsFormat::Millis, true))
}

/// A non-empty trimmed string from the value.
pub fn text(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(|value| value.trim().to_owned())
        .unwrap_or_default()
}
