//! Persisted telemetry state (`telemetry.json`). A missing file starts enabled with a fresh
//! install id; an unreadable or corrupt file keeps telemetry off so an opt-out is never lost.
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const TELEMETRY_FILE: &str = "telemetry.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryState {
    pub enabled: bool,
    pub install_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_sent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_heartbeat_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_offset: Option<u64>,
}

pub fn new_install_id() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::rng().fill(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

fn read_json_object(path: &Path) -> Option<Map<String, Value>> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(Map::new()),
        Err(_) => return None,
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

pub fn read_telemetry_state(data_dir: &Path) -> TelemetryState {
    let path = data_dir.join(TELEMETRY_FILE);
    let Some(raw) = read_json_object(&path) else {
        return TelemetryState {
            enabled: false,
            install_id: new_install_id(),
            install_sent: None,
            last_heartbeat_at: None,
            usage_offset: None,
        };
    };
    let mut changed = false;
    let enabled = match raw.get("enabled").and_then(Value::as_bool) {
        Some(value) => value,
        None => {
            changed = true;
            true
        }
    };
    let mut install_id = raw
        .get("installId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if install_id.is_empty() {
        install_id = new_install_id();
        changed = true;
    }
    let install_sent = raw.get("installSent").and_then(Value::as_bool);
    let last_heartbeat_at = raw
        .get("lastHeartbeatAt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let usage_offset = raw
        .get("usageOffset")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| value.floor() as u64);
    let state = TelemetryState {
        enabled,
        install_id,
        install_sent,
        last_heartbeat_at,
        usage_offset,
    };
    if changed && let Err(error) = write_telemetry_state(data_dir, &state) {
        crate::log_warn!("[telemetry] could not save state: {error}");
    }
    state
}

pub fn write_telemetry_state(data_dir: &Path, state: &TelemetryState) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(state).map_err(std::io::Error::other)?;
    crate::atomic::write_atomic(&data_dir.join(TELEMETRY_FILE), &json)
}
