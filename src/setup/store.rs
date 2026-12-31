//! Persistence of the first run: the setup transcript in `messages`, the finished marker in
//! the `setup` table, and opening the accepted sessions in the shared session store.
use std::path::Path;

use kou_protocol::{SessionInfo, SetupMessage, SetupProposal, SetupRole, SetupSession};
use rusqlite::{Connection, OptionalExtension};

use super::SetupError;
use crate::session::{SessionStore, TranscriptMessage, TranscriptRole};
use crate::storage::{StorageError, with_db};

pub const SETUP_AGENT: &str = "setup";
pub const PROPOSAL_NAME: &str = "proposal";
const HARNESS_NAME: &str = "harness";

#[derive(Debug, Clone, PartialEq)]
pub struct SetupChat {
    pub messages: Vec<SetupMessage>,
    pub proposal: Option<SetupProposal>,
}

pub(crate) fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn read_setup_chat(sessions: &SessionStore) -> Result<SetupChat, crate::session::SessionError> {
    let rows = sessions.load_transcript(SETUP_AGENT)?;
    let mut messages = Vec::new();
    for row in &rows {
        if row.name.as_deref() == Some(PROPOSAL_NAME) {
            continue;
        }
        let role = match row.role {
            TranscriptRole::User => SetupRole::User,
            TranscriptRole::Assistant => SetupRole::Assistant,
            _ => continue,
        };
        messages.push(SetupMessage {
            role,
            text: row.content.clone(),
            at: row.at.clone().unwrap_or_default(),
        });
    }
    let proposal = rows
        .iter()
        .rev()
        .filter(|row| row.name.as_deref() == Some(PROPOSAL_NAME))
        .find_map(|row| serde_json::from_str::<SetupProposal>(&row.content).ok());
    Ok(SetupChat { messages, proposal })
}

fn mark_finished(db: &Connection) -> Result<(), StorageError> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS setup(finished_at TEXT NOT NULL)")?;
    let at = now_iso();
    db.execute(
        "INSERT INTO setup(finished_at) SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM setup)",
        [at.as_str()],
    )?;
    Ok(())
}

/// True when the first run is over: the marker exists, or the person already wrote in a chat.
/// Background rows carry a name and are never taken for the person's words.
pub fn setup_finished(data_dir: &Path) -> Result<bool, StorageError> {
    with_db(data_dir, |db| {
        let has_table: Option<i64> = db
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'setup'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if has_table.is_some() {
            let done: Option<i64> = db
                .query_row("SELECT 1 FROM setup LIMIT 1", [], |row| row.get(0))
                .optional()?;
            if done.is_some() {
                return Ok(true);
            }
        }
        let used: Option<i64> = db
            .query_row(
                "SELECT 1 FROM messages JOIN sessions ON sessions.id = messages.agent \
                 WHERE role = 'user' AND coalesce(messages.name, '') = '' LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if used.is_some() {
            mark_finished(db)?;
            return Ok(true);
        }
        Ok(false)
    })
}

pub(crate) fn mark_setup_finished(data_dir: &Path) -> Result<(), StorageError> {
    with_db(data_dir, mark_finished)
}

pub(crate) fn transcript_message(
    role: TranscriptRole,
    content: &str,
    name: Option<&str>,
    at: Option<&str>,
) -> TranscriptMessage {
    TranscriptMessage {
        role,
        content: content.to_owned(),
        name: name.map(str::to_owned),
        at: at.map(str::to_owned),
        raw: None,
    }
}

fn session_key(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Opens the accepted sessions. The first one takes over the initial session while setup is
/// still pending; an existing name is reused and its context note is never repeated.
pub(crate) fn finish_setup(
    data_dir: &Path,
    sessions: &SessionStore,
    accepted: &[SetupSession],
) -> Result<Vec<SessionInfo>, SetupError> {
    let pending = !setup_finished(data_dir)?;
    let mut opened = Vec::with_capacity(accepted.len());
    for (index, item) in accepted.iter().enumerate() {
        let name = item.name.trim();
        let key = session_key(name);
        let existing = sessions
            .list_sessions()?
            .into_iter()
            .find(|session| session_key(&session.name) == key);
        let session = match existing {
            Some(session) => session,
            None if pending && index == 0 => {
                let default_id = sessions.default_session_id()?;
                sessions.rename_session(&default_id, name)?
            }
            None => sessions.create_session(name)?,
        };
        if let Some(context) = item
            .context
            .as_deref()
            .map(str::trim)
            .filter(|context| !context.is_empty())
        {
            let content =
                format!("Context the person gave for this session when setting up Kou:\n{context}");
            let known = sessions.load_transcript(&session.id)?;
            if !known.iter().any(|message| message.content == content) {
                let note =
                    transcript_message(TranscriptRole::User, &content, Some(HARNESS_NAME), None);
                sessions.append_messages(&session.id, &[note])?;
            }
        }
        opened.push(session);
    }
    if pending {
        mark_setup_finished(data_dir)?;
    }
    Ok(opened)
}
