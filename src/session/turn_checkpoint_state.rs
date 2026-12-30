//! Checkpoint data shapes and media extraction/restoration.
use std::collections::HashMap;

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::types::SessionError;
use crate::storage::StorageError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnOwner {
    Chat,
    Subagent,
}

impl TurnOwner {
    pub fn as_str(self) -> &'static str {
        match self {
            TurnOwner::Chat => "chat",
            TurnOwner::Subagent => "subagent",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TurnDeliveryFlags {
    pub used: bool,
    pub silent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempted: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnTodo {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SavedCall {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub input: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCheckpoint {
    pub version: u8,
    pub turn_id: String,
    pub owner: TurnOwner,
    pub session_id: String,
    pub channel: String,
    pub user: String,
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todo: Option<TurnTodo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub user_message_stored: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub messages: Option<Vec<Value>>,
    #[serde(default)]
    pub calls: Vec<SavedCall>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<TurnDeliveryFlags>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_call: Option<bool>,
}

impl TurnCheckpoint {
    pub fn new(
        turn_id: impl Into<String>,
        owner: TurnOwner,
        session_id: impl Into<String>,
        channel: impl Into<String>,
        user: impl Into<String>,
        id: impl Into<String>,
        text: impl Into<String>,
    ) -> Self {
        TurnCheckpoint {
            version: 1,
            turn_id: turn_id.into(),
            owner,
            session_id: session_id.into(),
            channel: channel.into(),
            user: user.into(),
            id: id.into(),
            text: text.into(),
            message_id: None,
            reply_to: None,
            reply_content: None,
            todo: None,
            name: None,
            user_message_stored: false,
            messages: None,
            calls: Vec::new(),
            delivery: None,
            in_call: None,
        }
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn bytes_from_array(items: &[Value]) -> Option<Vec<u8>> {
    items
        .iter()
        .map(|item| {
            item.as_u64()
                .filter(|value| *value <= 255)
                .map(|value| value as u8)
        })
        .collect()
}

fn bytes_from_object(map: &serde_json::Map<String, Value>) -> Option<Vec<u8>> {
    if !map.contains_key("0") {
        return None;
    }
    let mut indexed = Vec::with_capacity(map.len());
    for (key, value) in map {
        let index = key.parse::<usize>().ok()?;
        let byte = value.as_u64().filter(|value| *value <= 255)? as u8;
        indexed.push((index, byte));
    }
    indexed.sort_by_key(|(index, _)| *index);
    Some(indexed.into_iter().map(|(_, byte)| byte).collect())
}

fn extract_media(key: Option<&str>, value: &mut Value, media: &mut HashMap<String, Vec<u8>>) {
    if matches!(key, Some("data") | Some("image")) {
        let bytes = match value {
            Value::Array(items) => bytes_from_array(items),
            Value::Object(map) => bytes_from_object(map),
            _ => None,
        };
        if let Some(bytes) = bytes {
            let hash = sha256_hex(&bytes);
            media.insert(hash.clone(), bytes);
            *value = json!({ "$media": hash });
            return;
        }
    }
    match value {
        Value::Array(items) => {
            for item in items {
                extract_media(None, item, media);
            }
        }
        Value::Object(map) => {
            for (child_key, child) in map {
                extract_media(Some(child_key), child, media);
            }
        }
        _ => {}
    }
}

pub(super) fn serialize_state(
    state: &TurnCheckpoint,
    media: &mut HashMap<String, Vec<u8>>,
) -> Result<String, SessionError> {
    let mut value = serde_json::to_value(state).map_err(StorageError::from)?;
    extract_media(None, &mut value, media);
    serde_json::to_string(&value)
        .map_err(StorageError::from)
        .map_err(SessionError::from)
}

fn restore_media_value(
    db: &Connection,
    session_id: &str,
    key: Option<&str>,
    value: Value,
) -> Value {
    match value {
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .map(|item| restore_media_value(db, session_id, None, item))
                .collect(),
        ),
        Value::Object(map) => {
            if let Some(Value::String(hash)) = map.get("$media") {
                let blob: Option<Vec<u8>> = db
                    .query_row(
                        "SELECT data FROM turn_checkpoint_media WHERE session_id = ?1 AND hash = ?2",
                        params![session_id, hash],
                        |row| row.get(0),
                    )
                    .optional()
                    .ok()
                    .flatten();
                if let Some(bytes) = blob {
                    return Value::Array(bytes.into_iter().map(|byte| json!(byte)).collect());
                }
                return Value::Object(map);
            }
            if matches!(key, Some("data") | Some("image"))
                && let Some(bytes) = bytes_from_object(&map)
            {
                return Value::Array(bytes.into_iter().map(|byte| json!(byte)).collect());
            }
            Value::Object(
                map.into_iter()
                    .map(|(child_key, child)| {
                        let restored = restore_media_value(db, session_id, Some(&child_key), child);
                        (child_key, restored)
                    })
                    .collect(),
            )
        }
        other => other,
    }
}

pub(super) fn parse_state(db: &Connection, session_id: &str, raw: &str) -> Option<TurnCheckpoint> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let object = value.as_object()?;
    if object.get("version")?.as_u64()? != 1 {
        return None;
    }
    object.get("turnId")?.as_str()?;
    object.get("sessionId")?.as_str()?;
    let mut cleaned = value.clone();
    if let Some(object) = cleaned.as_object_mut()
        && !object.get("calls").is_some_and(Value::is_array)
    {
        object.insert("calls".to_owned(), Value::Array(Vec::new()));
    }
    let restored = restore_media_value(db, session_id, None, cleaned);
    let checkpoint: TurnCheckpoint = serde_json::from_value(restored).ok()?;
    (checkpoint.version == 1).then_some(checkpoint)
}
