use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::vault::atomic::write_private_atomic;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GoogleTokenRecord {
    #[serde(rename = "accessToken")]
    pub access_token: String,
    #[serde(rename = "refreshToken", skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    #[serde(rename = "expiresAt")]
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub scopes: Vec<String>,
}

pub fn token_file(data_dir: &Path) -> PathBuf {
    data_dir.join("integrations").join("google.json")
}

pub(super) fn string_field(record: &Map<String, Value>, key: &str) -> String {
    record
        .get(key)
        .and_then(Value::as_str)
        .map(|value| value.trim().to_owned())
        .unwrap_or_default()
}

fn parse_token_record(value: &Value) -> Option<GoogleTokenRecord> {
    let record = value.as_object()?;
    let access_token = string_field(record, "accessToken");
    if access_token.is_empty() {
        return None;
    }
    let expires_at = record
        .get("expiresAt")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())? as i64;
    let refresh_token = {
        let value = string_field(record, "refreshToken");
        (!value.is_empty()).then_some(value)
    };
    let email = {
        let value = string_field(record, "email");
        (!value.is_empty()).then_some(value)
    };
    let scopes = record
        .get("scopes")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    Some(GoogleTokenRecord {
        access_token,
        refresh_token,
        expires_at,
        email,
        scopes,
    })
}

/// Missing, unreadable or malformed token files all read as disconnected.
pub fn load_token(data_dir: &Path) -> Option<GoogleTokenRecord> {
    let raw = fs::read_to_string(token_file(data_dir)).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    parse_token_record(&value)
}

pub fn save_token(data_dir: &Path, token: &GoogleTokenRecord) -> Result<(), String> {
    let json = serde_json::to_string_pretty(token).map_err(|error| error.to_string())?;
    write_private_atomic(&token_file(data_dir), &json).map_err(|error| error.to_string())
}

pub fn remove_token_file(data_dir: &Path) -> Result<(), String> {
    match fs::remove_file(token_file(data_dir)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}
