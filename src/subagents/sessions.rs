//! Persistent registry for subagent sessions. Sessions close by deletion or TTL without
//! touching the transcript, which keeps its own evidence under `session-<id>`.
use std::path::Path;

use rand::Rng;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::session::{SessionStore, TranscriptMessage};
use crate::storage::{StorageError, open_db, with_db};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentSessionState {
    #[default]
    Idle,
    Asking,
}

impl AgentSessionState {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentSessionState::Idle => "idle",
            AgentSessionState::Asking => "asking",
        }
    }

    fn parse(value: &str) -> Self {
        match value {
            "asking" => AgentSessionState::Asking,
            _ => AgentSessionState::Idle,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSession {
    pub id: String,
    pub name: String,
    pub state: AgentSessionState,
    pub created_at: String,
    pub last_used_at: String,
    pub runs: i64,
    pub last_error: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SessionSpec {
    pub id: String,
    pub name: String,
    pub state: AgentSessionState,
    pub goal: String,
    pub profile: Option<String>,
    pub owner: String,
}

impl SessionSpec {
    pub fn new(id: impl Into<String>, name: impl Into<String>) -> Self {
        SessionSpec {
            id: id.into(),
            name: name.into(),
            state: AgentSessionState::Idle,
            goal: String::new(),
            profile: None,
            owner: String::new(),
        }
    }

    pub fn with_goal(mut self, goal: impl Into<String>) -> Self {
        self.goal = goal.into();
        self
    }

    pub fn with_profile(mut self, profile: Option<String>) -> Self {
        self.profile = profile.filter(|value| !value.is_empty());
        self
    }

    pub fn with_owner(mut self, owner: impl Into<String>) -> Self {
        self.owner = owner.into();
        self
    }
}

/// A session as the tool reports it: the live run overlays its persisted state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub id: String,
    pub name: String,
    pub state: String,
    pub created_at: String,
    pub last_used_at: String,
    pub runs: i64,
    pub last_error: String,
    pub goal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
}

impl SessionView {
    pub fn from_session(session: &AgentSession, running: bool) -> Self {
        SessionView {
            id: session.id.clone(),
            name: session.name.clone(),
            state: if running {
                "running".to_owned()
            } else {
                session.state.as_str().to_owned()
            },
            created_at: session.created_at.clone(),
            last_used_at: session.last_used_at.clone(),
            runs: session.runs,
            last_error: session.last_error.clone(),
            goal: session.goal.clone(),
            profile: session.profile.clone(),
        }
    }
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn random_uuid() -> String {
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

pub fn open_store(data_dir: &Path) -> Result<SessionStore, StorageError> {
    Ok(SessionStore::open(open_db(data_dir)?))
}

pub fn append_transcript(
    data_dir: &Path,
    agent_id: &str,
    messages: &[TranscriptMessage],
) -> Result<usize, String> {
    let store = open_store(data_dir).map_err(|error| error.to_string())?;
    store
        .append_messages(agent_id, messages)
        .map_err(|error| error.to_string())
}

pub fn load_transcript(data_dir: &Path, agent_id: &str) -> Result<Vec<TranscriptMessage>, String> {
    let store = open_store(data_dir).map_err(|error| error.to_string())?;
    store
        .load_transcript(agent_id)
        .map_err(|error| error.to_string())
}

pub fn create_session(data_dir: &Path, spec: &SessionSpec) -> Result<AgentSession, StorageError> {
    let now = now_iso();
    let profile = spec.profile.clone().filter(|value| !value.is_empty());
    let session = AgentSession {
        id: spec.id.clone(),
        name: spec.name.clone(),
        state: spec.state,
        created_at: now.clone(),
        last_used_at: now,
        runs: 0,
        last_error: String::new(),
        goal: spec.goal.clone(),
        profile: profile.clone(),
    };
    with_db(data_dir, |db| {
        db.execute(
            "INSERT INTO agent_sessions(id, name, state, created_at, last_used_at, runs, last_error, owner, goal, profile)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                session.id,
                session.name,
                session.state.as_str(),
                session.created_at,
                session.last_used_at,
                session.runs,
                session.last_error,
                spec.owner,
                session.goal,
                profile.unwrap_or_default(),
            ],
        )?;
        Ok(())
    })?;
    Ok(session)
}

pub fn get_session(
    data_dir: &Path,
    id: &str,
    owner: &str,
) -> Result<Option<AgentSession>, StorageError> {
    with_db(data_dir, |db| {
        let session = db
            .query_row(
                "SELECT id, name, state, created_at, last_used_at, runs, last_error, goal, profile
                 FROM agent_sessions WHERE id = ?1 AND owner = ?2 AND closed_at IS NULL",
                params![id, owner],
                row_to_session,
            )
            .optional()?;
        Ok(session)
    })
}

pub fn list_sessions(data_dir: &Path, owner: &str) -> Result<Vec<AgentSession>, StorageError> {
    with_db(data_dir, |db| {
        let mut statement = db.prepare(
            "SELECT id, name, state, created_at, last_used_at, runs, last_error, goal, profile
             FROM agent_sessions WHERE owner = ?1 AND closed_at IS NULL ORDER BY last_used_at DESC",
        )?;
        let rows = statement
            .query_map([owner], row_to_session)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

pub fn touch_session(data_dir: &Path, id: &str) -> Result<(), StorageError> {
    with_db(data_dir, |db| {
        db.execute(
            "UPDATE agent_sessions SET last_used_at = ?1 WHERE id = ?2",
            params![now_iso(), id],
        )?;
        Ok(())
    })
}

pub fn update_session_state(
    data_dir: &Path,
    id: &str,
    state: AgentSessionState,
) -> Result<(), StorageError> {
    with_db(data_dir, |db| {
        db.execute(
            "UPDATE agent_sessions SET state = ?1, last_used_at = ?2 WHERE id = ?3",
            params![state.as_str(), now_iso(), id],
        )?;
        Ok(())
    })
}

pub fn increment_runs(data_dir: &Path, id: &str) -> Result<(), StorageError> {
    with_db(data_dir, |db| {
        db.execute(
            "UPDATE agent_sessions SET runs = runs + 1, last_used_at = ?1 WHERE id = ?2",
            params![now_iso(), id],
        )?;
        Ok(())
    })
}

pub fn set_session_error(data_dir: &Path, id: &str, error: &str) -> Result<(), StorageError> {
    with_db(data_dir, |db| {
        db.execute(
            "UPDATE agent_sessions SET last_error = ?1, last_used_at = ?2 WHERE id = ?3",
            params![error, now_iso(), id],
        )?;
        Ok(())
    })
}

pub fn set_session_goal(data_dir: &Path, id: &str, goal: &str) -> Result<(), StorageError> {
    with_db(data_dir, |db| {
        db.execute(
            "UPDATE agent_sessions SET goal = ?1, last_used_at = ?2 WHERE id = ?3",
            params![goal, now_iso(), id],
        )?;
        Ok(())
    })
}

/// Assigns the session's model profile; an empty string clears it back to the default model.
pub fn set_session_profile(data_dir: &Path, id: &str, profile: &str) -> Result<(), StorageError> {
    with_db(data_dir, |db| {
        db.execute(
            "UPDATE agent_sessions SET profile = ?1, last_used_at = ?2 WHERE id = ?3",
            params![profile, now_iso(), id],
        )?;
        Ok(())
    })
}

pub fn delete_session(data_dir: &Path, id: &str) -> Result<bool, StorageError> {
    with_db(data_dir, |db| {
        let tx = db.unchecked_transaction()?;
        let changed = tx.execute(
            "UPDATE agent_sessions SET closed_at = ?1 WHERE id = ?2 AND closed_at IS NULL",
            params![now_iso(), id],
        )?;
        tx.execute("DELETE FROM subagent_runs WHERE session_id = ?1", [id])?;
        tx.execute(
            "DELETE FROM turn_checkpoints WHERE session_id = ?1",
            [format!("session-{id}")],
        )?;
        tx.commit()?;
        Ok(changed > 0)
    })
}

pub fn clear_turn_checkpoint(
    data_dir: &Path,
    agent_id: &str,
    run_id: Option<&str>,
) -> Result<(), StorageError> {
    with_db(data_dir, |db| {
        match run_id {
            Some(run_id) => {
                db.execute(
                    "DELETE FROM turn_checkpoints WHERE session_id = ?1 AND turn_id = ?2",
                    params![agent_id, run_id],
                )?;
            }
            None => {
                db.execute(
                    "DELETE FROM turn_checkpoints WHERE session_id = ?1",
                    [agent_id],
                )?;
            }
        }
        Ok(())
    })
}

/// Closes idle sessions past the TTL, preserving runs, checkpoints and pending notices.
pub fn sweep_expired_sessions(data_dir: &Path, ttl_ms: i64) -> Result<Vec<String>, StorageError> {
    let now = chrono::Utc::now();
    let cutoff = (now - chrono::Duration::milliseconds(ttl_ms))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let closed_at = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    with_db(data_dir, |db| {
        let mut statement = db.prepare(
            "UPDATE agent_sessions SET closed_at = ?1
             WHERE closed_at IS NULL AND last_used_at < ?2
             AND NOT EXISTS (SELECT 1 FROM subagent_runs WHERE session_id = agent_sessions.id)
             AND NOT EXISTS (SELECT 1 FROM turn_checkpoints WHERE session_id = 'session-' || agent_sessions.id)
             AND NOT EXISTS (SELECT 1 FROM pending_subagent_results WHERE agent = 'session-' || agent_sessions.id)
             RETURNING id",
        )?;
        let rows = statement
            .query_map(params![closed_at, cutoff], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

pub fn count_sessions(data_dir: &Path) -> Result<usize, StorageError> {
    with_db(data_dir, |db| {
        let count: i64 = db.query_row(
            "SELECT COUNT(*) FROM agent_sessions WHERE closed_at IS NULL",
            [],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    })
}

fn row_to_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgentSession> {
    let state: String = row.get(2)?;
    let profile: Option<String> = row.get(8).ok().flatten();
    Ok(AgentSession {
        id: row.get(0)?,
        name: row.get(1)?,
        state: AgentSessionState::parse(&state),
        created_at: row.get(3)?,
        last_used_at: row.get(4)?,
        runs: row.get(5)?,
        last_error: row.get(6)?,
        goal: row.get::<_, Option<String>>(7)?.unwrap_or_default(),
        profile: profile.filter(|value| !value.is_empty()),
    })
}
