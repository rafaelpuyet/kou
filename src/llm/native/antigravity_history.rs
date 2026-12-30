//! Writes an earlier conversation where Antigravity keeps its own, so it goes on from real turns.
use std::collections::HashMap;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use super::claude_history::Turn;
use super::client::random_uuid;

const LOCK_MS: u64 = 5_000;
const RETRY_MS: u64 = 25;
const DONE: u64 = 3;
const FAILED: u64 = 7;
const USER: (u64, u64) = (14, 19);
const MODEL: (u64, u64) = (15, 20);
const TOOL: (u64, u64) = (132, 140);
const ERROR_FIELD: u64 = 31;

enum FieldValue {
    Number(u64),
    Text(String),
    Bytes(Vec<u8>),
}

fn varint(value: u64) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut left = value;
    loop {
        bytes.push((left % 128 + if left >= 128 { 128 } else { 0 }) as u8);
        left /= 128;
        if left == 0 {
            return bytes;
        }
    }
}

/// A protobuf message from its numbered fields.
fn message(fields: Vec<(u64, FieldValue)>) -> Vec<u8> {
    let mut out = Vec::new();
    for (field, value) in fields {
        match value {
            FieldValue::Number(number) => {
                out.extend(varint(field * 8));
                out.extend(varint(number));
            }
            FieldValue::Text(text) => {
                let bytes = text.into_bytes();
                out.extend(varint(field * 8 + 2));
                out.extend(varint(bytes.len() as u64));
                out.extend(bytes);
            }
            FieldValue::Bytes(bytes) => {
                out.extend(varint(field * 8 + 2));
                out.extend(varint(bytes.len() as u64));
                out.extend(bytes);
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct Step {
    kind: (u64, u64),
    body: Vec<u8>,
    call: Option<Vec<u8>>,
    error: Option<Vec<u8>>,
}

impl Step {
    fn is_user(&self) -> bool {
        self.kind.0 == USER.0
    }
}

#[derive(Debug, Clone)]
pub struct EarlierConversation {
    pub steps: Vec<Step>,
    /// What the client has to tell back when it opens the conversation.
    pub said: String,
    pub calls: Vec<String>,
}

fn texts(blocks: &[Value]) -> String {
    blocks
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn images(blocks: &[Value]) -> Vec<Vec<u8>> {
    blocks
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("image"))
        .filter_map(|block| {
            let source = block.get("source")?;
            let media = source.get("media_type").and_then(Value::as_str)?;
            let data = source.get("data").and_then(Value::as_str)?;
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(data)
                .ok()?;
            Some(message(vec![
                (1, FieldValue::Text(media.to_owned())),
                (2, FieldValue::Bytes(decoded)),
            ]))
        })
        .collect()
}

pub fn earlier_conversation(
    turns: &[Turn],
    tool_name: &dyn Fn(&str) -> String,
) -> EarlierConversation {
    let mut steps: Vec<Step> = Vec::new();
    let mut said: Vec<String> = Vec::new();
    let mut calls: Vec<(String, Vec<u8>)> = Vec::new();
    let mut call_index: HashMap<String, usize> = HashMap::new();
    for turn in turns {
        let content = &turn.content;
        if turn.role == "assistant" {
            let text = texts(content);
            let mut body_fields = Vec::new();
            if !text.is_empty() {
                body_fields.push((1, FieldValue::Text(text.clone())));
                body_fields.push((8, FieldValue::Text(text.clone())));
            }
            for block in content
                .iter()
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
            {
                let id = block.get("id").and_then(Value::as_str).unwrap_or("");
                let name = block.get("name").and_then(Value::as_str).unwrap_or("");
                let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                let call = message(vec![
                    (1, FieldValue::Text(id.to_owned())),
                    (2, FieldValue::Text(tool_name(name))),
                    (3, FieldValue::Text(input.to_string())),
                ]);
                match call_index.get(id) {
                    Some(index) => calls[*index].1 = call.clone(),
                    None => {
                        call_index.insert(id.to_owned(), calls.len());
                        calls.push((id.to_owned(), call.clone()));
                    }
                }
                body_fields.push((7, FieldValue::Bytes(call)));
            }
            steps.push(Step {
                kind: MODEL,
                body: message(body_fields),
                call: None,
                error: None,
            });
            said.push(text);
            continue;
        }
        for result in content
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_result"))
        {
            let parts = result
                .get("content")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let text = texts(parts);
            let tool_use_id = result
                .get("tool_use_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let Some(index) = call_index.get(tool_use_id) else {
                continue;
            };
            let call = calls[*index].1.clone();
            let failed = result.get("is_error").and_then(Value::as_bool) == Some(true);
            if failed {
                steps.push(Step {
                    kind: TOOL,
                    body: message(vec![(2, FieldValue::Text(String::new()))]),
                    call: Some(call),
                    error: Some(message(vec![
                        (2, FieldValue::Text(text.clone())),
                        (3, FieldValue::Text(text)),
                    ])),
                });
            } else {
                let mut inner = vec![(1, FieldValue::Text(text))];
                for (at, image) in images(parts).into_iter().enumerate() {
                    let _ = at;
                    inner.push((4, FieldValue::Bytes(image)));
                }
                steps.push(Step {
                    kind: TOOL,
                    body: message(vec![(2, FieldValue::Bytes(message(inner)))]),
                    call: Some(call),
                    error: None,
                });
            }
        }
        let asked: Vec<Value> = content
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) != Some("tool_result"))
            .cloned()
            .collect();
        if asked.is_empty() {
            continue;
        }
        let text = texts(&asked);
        let mut fields = vec![
            (2, FieldValue::Text(text.clone())),
            (
                3,
                FieldValue::Bytes(message(vec![(1, FieldValue::Text(text.clone()))])),
            ),
        ];
        for image in images(&asked) {
            fields.push((9, FieldValue::Bytes(image)));
        }
        steps.push(Step {
            kind: USER,
            body: message(fields),
            call: None,
            error: None,
        });
        said.push(text);
    }
    EarlierConversation {
        steps,
        said: said.join(""),
        calls: calls.into_iter().map(|(id, _)| id).collect(),
    }
}

/// Another format than the one known, or a conversation that already has steps, fails and nothing is written.
fn write(path: &Path, session_id: &str, steps: &[Step]) -> Result<(), String> {
    let db = Connection::open(path).map_err(|error| error.to_string())?;
    db.execute_batch("BEGIN IMMEDIATE")
        .map_err(|error| error.to_string())?;
    let result = (|| -> Result<(), String> {
        let mut statement = db
            .prepare("SELECT trajectory_id FROM trajectory_meta WHERE cascade_id = ?1")
            .map_err(|error| error.to_string())?;
        let rows: Vec<String> = statement
            .query_map(params![session_id], |row| row.get::<_, Option<String>>(0))
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|row| row.unwrap_or_default())
            .collect();
        let Some(owner) = rows.first().cloned() else {
            return Err("unknown conversation".to_owned());
        };
        if rows.len() > 1 {
            return Err("unknown conversation".to_owned());
        }
        let existing: Option<i64> = db
            .query_row("SELECT idx FROM steps LIMIT 1", [], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())?;
        if existing.is_some() {
            return Err("unknown conversation".to_owned());
        }
        let seconds = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_secs())
            .unwrap_or(0);
        let at = message(vec![(1, FieldValue::Number(seconds))]);
        let run = random_uuid();
        let mut insert = db
            .prepare("INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
            .map_err(|error| error.to_string())?;
        for (index, step) in steps.iter().enumerate() {
            let status = if step.error.is_some() { FAILED } else { DONE };
            let mut metadata = vec![
                (1, FieldValue::Bytes(at.clone())),
                (3, FieldValue::Number(if step.is_user() { 4 } else { 2 })),
            ];
            if let Some(call) = &step.call {
                metadata.push((4, FieldValue::Bytes(call.clone())));
            }
            metadata.push((12, FieldValue::Text(run.clone())));
            metadata.push((
                20,
                FieldValue::Bytes(message(vec![
                    (1, FieldValue::Text(owner.clone())),
                    (2, FieldValue::Number(index as u64)),
                    (4, FieldValue::Text(session_id.to_owned())),
                ])),
            ));
            let metadata = message(metadata);
            let mut payload = vec![
                (1, FieldValue::Number(step.kind.0)),
                (4, FieldValue::Number(status)),
                (5, FieldValue::Bytes(metadata.clone())),
            ];
            if let Some(error) = &step.error {
                payload.push((ERROR_FIELD, FieldValue::Bytes(error.clone())));
            }
            payload.push((step.kind.1, FieldValue::Bytes(step.body.clone())));
            let payload = message(payload);
            let error_param: Option<Vec<u8>> = step.error.clone();
            insert
                .execute(params![
                    index as i64,
                    step.kind.0 as i64,
                    status as i64,
                    metadata,
                    error_param,
                    payload
                ])
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    })();
    match result {
        Ok(()) => {
            db.execute_batch("COMMIT")
                .map_err(|error| error.to_string())?;
            Ok(())
        }
        Err(error) => {
            let _ = db.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

/// The client lets go of the file a moment after it closes the conversation.
pub async fn write_earlier(path: &Path, session_id: &str, steps: &[Step]) -> Result<(), String> {
    let deadline = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
        + LOCK_MS;
    loop {
        match write(path, session_id, steps) {
            Ok(()) => return Ok(()),
            Err(error) => {
                let lower = error.to_lowercase();
                let busy = lower.contains("locked") || lower.contains("busy");
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|elapsed| elapsed.as_millis() as u64)
                    .unwrap_or(0);
                if !busy || now > deadline {
                    return Err(error);
                }
                tokio::time::sleep(Duration::from_millis(RETRY_MS)).await;
            }
        }
    }
}
