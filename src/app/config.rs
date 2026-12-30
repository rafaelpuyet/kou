//! Shared app constants and tolerant config helpers.
use std::path::Path;

use serde_json::Value;

pub const CHAT_SESSION_ID: &str = "kou";
pub const EPHEMERAL_SESSION_ID: &str = "kou:ephemeral";
pub const NO_MODEL_CONFIGURED: &str = "No model configured";

/// Reads `kou.config.json` from a folder; a missing or invalid file is an empty object.
pub fn read_raw_config_sync(cwd: &Path) -> Value {
    let path = cwd.join("kou.config.json");
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| Value::Object(Default::default()))
}

pub fn api_key_status(api_key: &str) -> &'static str {
    if api_key.trim().is_empty() {
        "empty"
    } else {
        "set (redacted)"
    }
}

/// Builds an optional subsystem; a failure disables it instead of aborting boot.
pub fn safe_lane<T>(lane: &str, build: impl FnOnce() -> Result<T, String>) -> Option<T> {
    match build() {
        Ok(value) => Some(value),
        Err(reason) => {
            crate::log_warn!("[{lane}] disabled: {reason} (continuing without it)");
            None
        }
    }
}
