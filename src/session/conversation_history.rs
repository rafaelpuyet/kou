//! Reconstructs the visible conversation from transcript rows.
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use super::conversation::{ConversationEntry, read_user_attachment};
use super::conversation_tools::{Pending, Row, read_tool_step, structured_calls};
use super::types::SessionError;

static ROUTINE_DELIVERY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\[routine:([^\]\s]+)[^\]]*\]\s*(?:Delivered to user|Queued for delivery):\s*")
        .expect("routine delivery pattern")
});
static STAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\[[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}\]\s*").expect("stamp pattern")
});

fn is_control(text: &str) -> bool {
    text.starts_with('[') || text == "Closed." || text == "Turn closed."
}

fn has_visible_text(row: &Row) -> Option<bool> {
    let raw = row.raw.as_deref()?;
    let value: Value = serde_json::from_str(raw).ok()?;
    let content = value.get("content")?.as_array()?;
    Some(content.iter().any(|part| {
        part.get("type").and_then(Value::as_str) == Some("text")
            && part
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|text| !text.trim().is_empty())
    }))
}

fn visible_entries(rows: Vec<Row>) -> Vec<ConversationEntry> {
    let mut entries = Vec::new();
    let mut pending = Pending::default();
    for index in 0..rows.len() {
        let row = &rows[index];
        let next = rows.get(index + 1);
        if row
            .name
            .as_deref()
            .is_some_and(|name| !name.trim().is_empty())
        {
            continue;
        }
        let text = STAMP.replace(row.content.trim(), "").into_owned();
        if row.role == "assistant" {
            let calls = structured_calls(row, &text);
            if !calls.is_empty() {
                let result = next.filter(|next| next.role == "tool");
                entries.extend(read_tool_step(&calls, result, &row.at, &mut pending));
                continue;
            }
            if text.is_empty() {
                continue;
            }
            if is_control(&text) {
                pending.sent = false;
                continue;
            }
            if pending.sent && has_visible_text(row) == Some(true) {
                entries.push(ConversationEntry::Message {
                    text,
                    media: None,
                    at: row.at.clone(),
                    routine: None,
                });
                pending.sent = false;
            }
            continue;
        }
        if row.role == "tool" {
            continue;
        }
        pending.sent = false;
        if row.role != "user" {
            continue;
        }
        if let Some(parsed) = read_user_attachment(&text) {
            entries.push(ConversationEntry::User {
                text: parsed.text,
                attachment: Some(parsed.attachment),
                at: row.at.clone(),
            });
            continue;
        }
        let routine = ROUTINE_DELIVERY
            .captures(&text)
            .and_then(|captures| captures.get(1))
            .map(|value| value.as_str().trim().to_owned())
            .unwrap_or_default();
        let body = ROUTINE_DELIVERY.replace(&text, "").into_owned();
        if !body.is_empty() && !is_control(&body) {
            let routine = (!routine.is_empty()).then_some(routine);
            if body == text {
                entries.push(ConversationEntry::User {
                    text: body,
                    attachment: None,
                    at: row.at.clone(),
                });
            } else {
                entries.push(ConversationEntry::Message {
                    text: body,
                    media: None,
                    at: row.at.clone(),
                    routine,
                });
            }
        }
    }
    entries
}

fn has_raw_column(db: &Connection) -> rusqlite::Result<bool> {
    let mut statement = db.prepare("PRAGMA table_info(messages)")?;
    let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
    for name in rows {
        if name? == "raw" {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn read_conversation_from_connection(
    db: &Connection,
    agent_id: &str,
    limit: i64,
) -> Result<Vec<ConversationEntry>, SessionError> {
    if limit <= 0 {
        return Ok(Vec::new());
    }
    let raw = if has_raw_column(db)? { "raw" } else { "NULL" };
    let sql =
        format!("SELECT name, role, content, at, {raw} FROM messages WHERE agent = ?1 ORDER BY id");
    let mut statement = db.prepare(&sql)?;
    let rows = statement
        .query_map([agent_id], |row| {
            Ok(Row {
                name: row.get(0)?,
                role: row.get(1)?,
                content: row.get(2)?,
                at: row.get(3)?,
                raw: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut entries = visible_entries(rows);
    entries.sort_by(|left, right| left.at().cmp(right.at()));
    let keep = limit as usize;
    if entries.len() > keep {
        entries = entries.split_off(entries.len() - keep);
    }
    Ok(entries)
}

pub fn read_conversation(
    data_dir: &Path,
    agent_id: &str,
    limit: i64,
) -> Result<Vec<ConversationEntry>, SessionError> {
    if limit <= 0 {
        return Ok(Vec::new());
    }
    let path = data_dir.join("kou.db");
    if !path.exists() {
        return Ok(Vec::new());
    }
    let db = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(std::time::Duration::from_millis(5000))?;
    read_conversation_from_connection(&db, agent_id, limit)
}
