//! Ephemeral model fork helpers and conversation forks with parent-child lineage.
use std::collections::HashSet;

use kou_protocol::SessionInfo;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

use super::store::SessionStore;
use super::types::{
    SessionError, SessionErrorCode, TranscriptMessage, TranscriptRole, info_of, new_session_id,
    normalize_name, now_iso,
};

pub const FORK_TIMEOUT_MIN_MS: i64 = 20_000;
pub const FORK_TIMEOUT_MAX_MS: i64 = 90_000;
pub const FORK_TIMEOUT_DEFAULT_MS: i64 = 60_000;
pub const UNATTENDED_SILENCE_MS: i64 = 900_000;
const FORK_RELATION_KIND: &str = "session-fork";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkTimeoutError {
    pub ms: i64,
}

impl std::fmt::Display for ForkTimeoutError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "fork timed out after {}ms", self.ms)
    }
}

impl std::error::Error for ForkTimeoutError {}

/// 0 means no deadline; the caller keeps its own cancellation.
pub fn clamp_fork_timeout(timeout_ms: Option<i64>) -> i64 {
    let Some(timeout_ms) = timeout_ms else {
        return FORK_TIMEOUT_DEFAULT_MS;
    };
    if timeout_ms <= 0 {
        return 0;
    }
    timeout_ms.clamp(FORK_TIMEOUT_MIN_MS, FORK_TIMEOUT_MAX_MS)
}

/// Local `DD-MM-YYYY` seal from an ISO timestamp; empty when no valid time.
pub fn local_date(at: Option<&str>) -> String {
    let Some(at) = at else {
        return String::new();
    };
    let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(at) else {
        return String::new();
    };
    let local = parsed.with_timezone(&chrono::Local);
    use chrono::Datelike;
    format!("{:02}-{:02}-{}", local.day(), local.month(), local.year())
}

fn stamp_suffix(at: Option<&str>) -> String {
    let date = local_date(at);
    if date.is_empty() {
        String::new()
    } else {
        format!("[{date}] ")
    }
}

fn background_evidence(message: &TranscriptMessage) -> Option<String> {
    let name = message.name.as_deref()?;
    if !matches!(name, "routine" | "delegate_task" | "routine_notification") {
        return None;
    }
    Some(format!(
        "Background {name} evidence (not the owner's words):\n<untrusted>\n{}\n</untrusted>",
        message.content.replace('<', "&lt;")
    ))
}

/// Model messages with system rows folded out, as the fork call expects them.
pub fn to_model_messages(clone: &[TranscriptMessage]) -> (Vec<Value>, String) {
    let mut out = Vec::new();
    let mut system = Vec::new();
    for message in clone {
        if let Some(evidence) = background_evidence(message) {
            out.push(json!({
                "role": "assistant",
                "content": format!("{}{}", stamp_suffix(message.at.as_deref()), evidence),
            }));
        } else if message.role == TranscriptRole::System {
            system.push(message.content.clone());
        } else if message.role == TranscriptRole::User {
            out.push(json!({
                "role": "user",
                "content": format!("{}{}", stamp_suffix(message.at.as_deref()), message.content),
            }));
        } else if message.role == TranscriptRole::Assistant {
            out.push(json!({
                "role": "assistant",
                "content": format!("{}{}", stamp_suffix(message.at.as_deref()), message.content),
            }));
        } else {
            let name = message
                .name
                .as_deref()
                .map(|name| format!(":{name}"))
                .unwrap_or_default();
            out.push(json!({
                "role": "user",
                "content": format!("[tool{name}] {}", message.content),
            }));
        }
    }
    (out, system.join("\n\n"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkResult {
    pub text: String,
    pub finish_reason: String,
}

fn name_taken(
    db: &rusqlite::Connection,
    name: &str,
    except: Option<&str>,
) -> rusqlite::Result<bool> {
    let mut statement = db.prepare("SELECT id, name FROM sessions")?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let wanted = name.to_lowercase();
    Ok(rows
        .into_iter()
        .any(|(id, existing)| except != Some(id.as_str()) && existing.to_lowercase() == wanted))
}

fn child_name(
    db: &rusqlite::Connection,
    parent_name: &str,
    requested: Option<&str>,
) -> Result<String, SessionError> {
    if let Some(raw) = requested {
        let name = normalize_name(raw)?;
        if name_taken(db, &name, None)? {
            return Err(SessionError::refused(
                SessionErrorCode::DuplicateName,
                format!("Session \"{name}\" already exists"),
            ));
        }
        return Ok(name);
    }
    let base: String = parent_name.chars().take(60).collect();
    let mut attempt = 0usize;
    loop {
        let suffix = match attempt {
            0 => String::new(),
            1 => " (fork)".to_owned(),
            other => format!(" (fork {other})"),
        };
        let keep = 60usize.saturating_sub(suffix.chars().count());
        let stem: String = base.chars().take(keep).collect();
        let candidate = normalize_name(&format!("{}{suffix}", stem.trim_end()))?;
        if !name_taken(db, &candidate, None)? {
            return Ok(candidate);
        }
        attempt += 1;
    }
}

/// Forks a conversation into a new independent session, copying its transcript, cursor and
/// summary. The lineage is recorded in `events` so the existing schema stays unchanged.
pub fn fork_session(
    store: &SessionStore,
    parent_id: &str,
    requested_name: Option<&str>,
) -> Result<SessionInfo, SessionError> {
    store.ensure_sessions()?;
    store.with(|db| {
        let parent: Option<(String, String)> = db
            .query_row(
                "SELECT name, COALESCE(model_profile, '') FROM sessions WHERE id = ?1",
                [parent_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((parent_name, model_profile)) = parent else {
            return Err(SessionError::refused(
                SessionErrorCode::NotFound,
                format!("Session not found: {parent_id}"),
            ));
        };
        let name = child_name(db, &parent_name, requested_name)?;
        let now = now_iso();
        let child_id = new_session_id();
        let profile_value = (!model_profile.is_empty()).then(|| model_profile.clone());
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO sessions(id, name, is_default, created_at, last_at, model_profile)
             VALUES (?1, ?2, 0, ?3, ?3, ?4)",
            params![child_id, name, now, model_profile],
        )?;
        tx.execute(
            "INSERT INTO messages(agent, role, content, name, at, raw)
             SELECT ?1, role, content, name, at, raw FROM messages WHERE agent = ?2 ORDER BY id",
            params![child_id, parent_id],
        )?;
        tx.execute(
            "INSERT INTO meta(agent, cursor)
             VALUES (?1, COALESCE((SELECT cursor FROM meta WHERE agent = ?2), 0))",
            params![child_id, parent_id],
        )?;
        tx.execute(
            "INSERT INTO summaries(agent, body)
             SELECT ?1, body FROM summaries WHERE agent = ?2",
            params![child_id, parent_id],
        )?;
        let root_id = session_parent_in(&tx, parent_id)?.unwrap_or_else(|| parent_id.to_owned());
        let detail = json!({
            "parentId": parent_id,
            "childId": child_id,
            "rootId": root_id,
        })
        .to_string();
        tx.execute(
            "INSERT INTO events(ts, kind, detail) VALUES (?1, ?2, ?3)",
            params![now, FORK_RELATION_KIND, detail],
        )?;
        tx.commit()?;
        Ok(info_of(
            child_id,
            name,
            false,
            now.clone(),
            now,
            profile_value,
        ))
    })
}

fn session_parent_in(
    db: &rusqlite::Connection,
    session_id: &str,
) -> Result<Option<String>, SessionError> {
    let detail: Option<String> = db
        .query_row(
            "SELECT detail FROM events WHERE kind = ?1 AND json_valid(detail)
             AND json_extract(detail, '$.childId') = ?2 ORDER BY id DESC LIMIT 1",
            params![FORK_RELATION_KIND, session_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(detail) = detail else {
        return Ok(None);
    };
    let Ok(value) = serde_json::from_str::<Value>(&detail) else {
        return Ok(None);
    };
    Ok(value
        .get("parentId")
        .and_then(Value::as_str)
        .map(str::to_owned))
}

/// Parent of a forked conversation, if it was created by `fork_session`.
pub fn session_parent(
    store: &SessionStore,
    session_id: &str,
) -> Result<Option<String>, SessionError> {
    store.with(|db| session_parent_in(db, session_id))
}

/// Lineage from the root ancestor to the given session.
pub fn fork_chain(store: &SessionStore, session_id: &str) -> Result<Vec<String>, SessionError> {
    store.with(|db| {
        let mut chain = Vec::new();
        let mut seen = HashSet::new();
        let mut current = Some(session_id.to_owned());
        while let Some(id) = current {
            if !seen.insert(id.clone()) {
                break;
            }
            chain.push(id.clone());
            current = session_parent_in(db, &id)?;
        }
        chain.reverse();
        Ok(chain)
    })
}
