//! Event store schema and the one-time import of the append-only JSON log older releases wrote.
use std::fs;
use std::io::Read;
use std::path::Path;

use kou_protocol::PushEvent;
use rusqlite::{Connection, params};

use crate::storage::StorageError;

pub(super) const SCHEMA: &str = "CREATE TABLE metadata(epoch TEXT NOT NULL, next INTEGER NOT NULL);
     CREATE TABLE events(id INTEGER PRIMARY KEY, session TEXT NOT NULL, kind TEXT NOT NULL,
       ref TEXT, body TEXT NOT NULL);
     CREATE INDEX by_session ON events(session, id);
     CREATE INDEX by_time ON events(session, json_extract(body, '$.at'), id);
     CREATE INDEX by_reference ON events(kind, ref, id);
     CREATE INDEX by_kind ON events(session, kind, id);
     CREATE TABLE pending(key TEXT PRIMARY KEY, id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE);
     CREATE TABLE deliveries(delivery_id TEXT PRIMARY KEY, hash TEXT NOT NULL, event_id INTEGER NOT NULL);";

pub(super) const ENSURE_DELIVERIES: &str = "CREATE TABLE IF NOT EXISTS deliveries(delivery_id TEXT PRIMARY KEY, hash TEXT NOT NULL, event_id INTEGER NOT NULL);";

/// Reads the append-only log of the earlier releases: one JSON object per line, with a header
/// carrying the epoch and the next id.
pub(super) fn import_legacy_log(db: &Connection, legacy: &Path) -> Result<(), StorageError> {
    let mut epoch = new_epoch();
    let mut next: i64 = 1;
    if legacy.exists() {
        let text = read_tolerant(legacy)?;
        let mut first = true;
        for line in text.lines().filter(|line| !line.trim().is_empty()) {
            let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
                continue;
            };
            if first {
                if let Some(events) = value.get("events").and_then(serde_json::Value::as_array) {
                    for event in events {
                        if let Ok(event) = serde_json::from_value::<PushEvent>(event.clone()) {
                            super::rows::insert_event(db, &event)?;
                        }
                    }
                    next = value
                        .get("nextId")
                        .and_then(serde_json::Value::as_i64)
                        .unwrap_or(1);
                    break;
                }
                if let Some(header) = value.get("epoch").and_then(serde_json::Value::as_str) {
                    epoch = header.to_owned();
                    next = value
                        .get("nextId")
                        .and_then(serde_json::Value::as_i64)
                        .unwrap_or(1);
                } else if let Ok(event) = serde_json::from_value::<PushEvent>(value) {
                    super::rows::insert_event(db, &event)?;
                }
                first = false;
                continue;
            }
            if let Ok(event) = serde_json::from_value::<PushEvent>(value) {
                super::rows::insert_event(db, &event)?;
            }
        }
    }
    let next: i64 = db.query_row(
        "SELECT max(?1, coalesce((SELECT max(id) + 1 FROM events), 1))",
        [next],
        |row| row.get(0),
    )?;
    db.execute("INSERT INTO metadata VALUES (?1, ?2)", params![epoch, next])?;
    Ok(())
}

fn read_tolerant(path: &Path) -> Result<String, StorageError> {
    let mut file = fs::File::open(path)?;
    let mut text = String::new();
    file.read_to_string(&mut text)?;
    Ok(text)
}

/// A header epoch: unique per store, not a device identifier.
fn new_epoch() -> String {
    use rand::Rng;

    let mut rng = rand::rng();
    let mut bytes = [0u8; 16];
    for byte in &mut bytes {
        *byte = rng.random();
    }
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
