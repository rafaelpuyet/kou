//! Temporal awareness shared by the main turn and scheduled runs: the opening bracket that
//! carries the stamp and the gap since the user last heard from us.
use std::path::Path;

use chrono::{DateTime, SecondsFormat, Utc};

use crate::llm::messages::{format_gap as model_gap, format_stamp as model_stamp};
use crate::session::{SessionStore, TranscriptMessage, TranscriptRole};
use crate::tools::send_message::is_silent_text;

/// e.g. "Tue Oct 7, 09:15"; empty when no valid time.
pub fn format_stamp(at: Option<&str>) -> String {
    model_stamp(at)
}

/// Human gap between two instants, e.g. "9h 40m", "3d 2h", "12m".
pub fn format_gap(ms: i64) -> String {
    model_gap(ms)
}

/// Time of the last message actually sent to the user (assistant, not a silence marker).
pub fn last_sent_at(messages: &[TranscriptMessage]) -> Option<String> {
    messages
        .iter()
        .rev()
        .find(|message| {
            message.role == TranscriptRole::Assistant && !is_silent_text(&message.content)
        })
        .and_then(|message| message.at.clone())
}

/// Later of two ISO timestamps (ISO-8601 sorts lexically). None when neither is set.
pub fn later_of(a: Option<&str>, b: Option<&str>) -> Option<String> {
    let left = a.unwrap_or("").trim();
    let right = b.unwrap_or("").trim();
    if left.is_empty() {
        return (!right.is_empty()).then(|| right.to_owned());
    }
    if right.is_empty() {
        return Some(left.to_owned());
    }
    Some(if left >= right { left } else { right }.to_owned())
}

fn base_bracket(previous: Option<&str>, now: DateTime<Utc>) -> String {
    let stamp = format_stamp(Some(&now.to_rfc3339_opts(SecondsFormat::Millis, true)));
    let gap = match previous.map(str::trim).filter(|value| !value.is_empty()) {
        Some(previous) => {
            let previous_ms = DateTime::parse_from_rfc3339(previous)
                .map(|parsed| parsed.timestamp_millis())
                .unwrap_or_else(|_| now.timestamp_millis());
            format!(
                "{} since the last message with the user",
                format_gap(now.timestamp_millis() - previous_ms)
            )
        }
        None => "conversation started".to_owned(),
    };
    format!("{stamp} — {gap}")
}

/// Opening bracket for a message that starts a conversation (main cold start or scheduled run).
pub fn opening_when(prev_sent_at: Option<&str>, now: DateTime<Utc>) -> String {
    base_bracket(prev_sent_at, now)
}

/// Opening bracket computed with the current instant.
pub fn opening_when_now(prev_sent_at: Option<&str>) -> String {
    opening_when(prev_sent_at, Utc::now())
}

/// Last real contact with the user: a delivered reply or a delivered product notice.
pub fn last_contact_at(data_dir: &Path, agent_id: &str) -> Option<String> {
    let db = crate::storage::open_db(data_dir).ok()?;
    let store = SessionStore::open(db);
    let sent = store
        .load_transcript(agent_id)
        .ok()
        .and_then(|all| last_sent_at(&all));
    let notice = store.last_notice_at(agent_id).ok().flatten();
    later_of(sent.as_deref(), notice.as_deref())
}

/// Opening bracket computed directly from a profile's transcript.
pub fn transcript_when(data_dir: &Path, agent_id: &str, now: DateTime<Utc>) -> String {
    let bracket = |previous: Option<&str>| {
        base_bracket(previous, now)
            .replace("conversation started", "no earlier message with the user")
    };
    match last_contact_at(data_dir, agent_id) {
        Some(previous) => bracket(Some(&previous)),
        None => bracket(None),
    }
}
