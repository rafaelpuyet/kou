//! Validation-first live settings change: unknown fields reject the whole patch.
use serde_json::Value;

use super::snapshot::{SettingsDeps, SettingsSnapshot, default_memory, read_settings};
use super::store::{SearchChoice, SttChoice, VoiceChoice};
use super::validate::{
    validate_memory_patch, validate_stt_patch, validate_telemetry_patch, validate_voice_patch,
};

pub const LIVE_KEYS: [&str; 5] = ["voice", "stt", "memory", "compactionThreshold", "telemetry"];

/// Validates the whole change before applying anything; returns the refreshed snapshot.
pub fn apply_settings(patch: &Value, deps: &SettingsDeps) -> Result<SettingsSnapshot, String> {
    let object = patch
        .as_object()
        .ok_or_else(|| "settings must be a JSON object".to_owned())?;
    let unknown: Vec<&String> = object
        .keys()
        .filter(|key| !LIVE_KEYS.contains(&key.as_str()))
        .collect();
    if !unknown.is_empty() {
        let names: Vec<&str> = unknown.iter().map(|key| key.as_str()).collect();
        return Err(format!(
            "only {} can be changed here; {} is not available",
            LIVE_KEYS.join(", "),
            names.join(", ")
        ));
    }
    let voice: Option<VoiceChoice> = match object.get("voice") {
        Some(raw) => Some(validate_voice_patch(raw, &(deps.voice)())?),
        None => None,
    };
    let stt: Option<SttChoice> = match object.get("stt") {
        Some(raw) => Some(validate_stt_patch(raw)?),
        None => None,
    };
    let memory = match object.get("memory") {
        Some(raw) => {
            let current = deps
                .memory
                .as_ref()
                .map(|read| read())
                .unwrap_or_else(default_memory);
            Some(validate_memory_patch(raw, &current)?)
        }
        None => None,
    };
    let threshold = match object.get("compactionThreshold") {
        Some(value) => {
            let number = value
                .as_f64()
                .filter(|number| number.is_finite() && (0.1..=0.95).contains(number))
                .ok_or_else(|| {
                    "compactionThreshold has to be a number between 0.1 and 0.95".to_owned()
                })?;
            Some(number)
        }
        None => None,
    };
    let telemetry_enabled = match object.get("telemetry") {
        Some(raw) => Some(validate_telemetry_patch(raw)?),
        None => None,
    };

    if let Some(voice) = voice {
        (deps.set_voice)(voice);
    }
    if let Some(stt) = stt {
        (deps.set_stt)(stt);
    }
    if let Some(memory) = memory
        && let Some(setter) = &deps.set_memory
    {
        setter(memory);
    }
    if let Some(threshold) = threshold {
        (deps.set_compaction_threshold)(threshold);
    }
    if let Some(enabled) = telemetry_enabled
        && let Some(setter) = &deps.set_telemetry
    {
        setter(enabled);
    }
    Ok(read_settings(deps))
}

/// Applies a validated search patch through the injected setter.
pub fn apply_search_choice(deps: &SettingsDeps, patch: SearchChoice) {
    if let Some(setter) = &deps.set_memory {
        setter(patch);
    }
}
