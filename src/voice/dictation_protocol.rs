use base64::Engine;
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};

use crate::voice::abort::AbortSignal;

fn deserialize_positive_window<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    let value = u64::deserialize(deserializer)?;
    if value == 0 {
        return Err(serde::de::Error::custom("window must be positive"));
    }
    Ok(value)
}

fn deserialize_optional_positive<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<u64>::deserialize(deserializer)?;
    if value == Some(0) {
        return Err(serde::de::Error::custom("window must be positive"));
    }
    Ok(value)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DictationTranscribeRequest {
    pub audio_base64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DictationFocusRequest {
    #[serde(deserialize_with = "deserialize_positive_window")]
    pub window: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DictationTypeRequest {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_positive"
    )]
    pub window: Option<u64>,
}

pub fn decode_audio_base64(raw: &str) -> Result<Vec<u8>, String> {
    if raw.trim().is_empty() {
        return Err("audioBase64 is required".to_owned());
    }
    let filtered: String = raw
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '+' | '/' | '=' | '-' | '_')
        })
        .map(|character| match character {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .collect();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(filtered)
        .unwrap_or_default();
    if decoded.is_empty() {
        return Err("audioBase64 is empty".to_owned());
    }
    Ok(decoded)
}

#[derive(Debug, Clone, Default)]
pub struct DictationTranscribeOptions {
    pub preview: bool,
    pub signal: Option<AbortSignal>,
}

#[derive(Debug, Clone, Default)]
pub struct DictationTypeOptions {
    pub continuation: bool,
    pub window: Option<u64>,
    pub signal: Option<AbortSignal>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum DictationTranscribeResult {
    Ok { text: String },
    Failed { error: String },
}

#[derive(Debug, Clone, PartialEq)]
pub enum DictationTypeResult {
    Ok { text: String },
    Failed { error: String },
}

impl Serialize for DictationTranscribeResult {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Ok { text } => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("ok", &true)?;
                map.serialize_entry("text", text)?;
                map.end()
            }
            Self::Failed { error } => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("ok", &false)?;
                map.serialize_entry("error", error)?;
                map.end()
            }
        }
    }
}

impl Serialize for DictationTypeResult {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Ok { text } => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("ok", &true)?;
                map.serialize_entry("text", text)?;
                map.end()
            }
            Self::Failed { error } => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("ok", &false)?;
                map.serialize_entry("error", error)?;
                map.end()
            }
        }
    }
}

pub fn focus_result_json(focused: bool) -> Value {
    if focused {
        json!({"ok": true})
    } else {
        json!({"ok": false, "error": "could not focus the target window"})
    }
}
