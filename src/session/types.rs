use kou_protocol::SessionInfo;
use rand::Rng;
use serde::{Deserialize, Serialize};

use crate::storage::StorageError;

/// Id of the conversation that existed before sessions: migrated as the first default session.
pub const LEGACY_SESSION_ID: &str = "kou";
pub const DEFAULT_SESSION_NAME: &str = "Kou";
pub const MAX_SESSION_NAME: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TranscriptRole {
    System,
    User,
    Assistant,
    Tool,
}

impl TranscriptRole {
    pub fn as_str(self) -> &'static str {
        match self {
            TranscriptRole::System => "system",
            TranscriptRole::User => "user",
            TranscriptRole::Assistant => "assistant",
            TranscriptRole::Tool => "tool",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "system" => Some(TranscriptRole::System),
            "user" => Some(TranscriptRole::User),
            "assistant" => Some(TranscriptRole::Assistant),
            "tool" => Some(TranscriptRole::Tool),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptMessage {
    pub role: TranscriptRole,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    /// Original JSON for exact replay (tool calls, tool results); absent when text-only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
}

impl TranscriptMessage {
    pub fn new(role: TranscriptRole, content: impl Into<String>) -> Self {
        TranscriptMessage {
            role,
            content: content.into(),
            name: None,
            at: None,
            raw: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionMeta {
    /// Index of the first transcript entry no longer in the prompt.
    pub cursor: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionErrorCode {
    InvalidName,
    DuplicateName,
    NotFound,
    LastSession,
}

impl std::fmt::Display for SessionErrorCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl SessionErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            SessionErrorCode::InvalidName => "invalid_name",
            SessionErrorCode::DuplicateName => "duplicate_name",
            SessionErrorCode::NotFound => "not_found",
            SessionErrorCode::LastSession => "last_session",
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SessionError {
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error("{code}: {message}")]
    Refused {
        code: SessionErrorCode,
        message: String,
    },
}

impl From<rusqlite::Error> for SessionError {
    fn from(error: rusqlite::Error) -> Self {
        SessionError::Storage(StorageError::Sqlite(error))
    }
}

impl From<std::io::Error> for SessionError {
    fn from(error: std::io::Error) -> Self {
        SessionError::Storage(StorageError::Io(error))
    }
}

impl SessionError {
    pub(crate) fn refused(code: SessionErrorCode, message: impl Into<String>) -> Self {
        SessionError::Refused {
            code,
            message: message.into(),
        }
    }
}

/// A profile has one conversation; `:` stays legal for ephemeral and legacy ids.
pub(super) fn is_valid_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'-'))
}

pub fn new_session_id() -> String {
    let mut rng = rand::rng();
    let mut bytes = [0u8; 12];
    for byte in &mut bytes {
        *byte = rng.random();
    }
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("s{hex}")
}

pub fn normalize_name(raw: &str) -> Result<String, SessionError> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let name = collapsed.trim();
    if name.is_empty()
        || name.encode_utf16().count() > MAX_SESSION_NAME
        || name.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
    {
        return Err(SessionError::refused(
            SessionErrorCode::InvalidName,
            format!("Session name must be 1 to {MAX_SESSION_NAME} characters"),
        ));
    }
    Ok(name.to_owned())
}

pub(super) fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Builds the info record the protocol returns for a session row.
pub(super) fn info_of(
    id: String,
    name: String,
    is_default: bool,
    created_at: String,
    last_at: String,
    model_profile: Option<String>,
) -> SessionInfo {
    SessionInfo {
        id,
        name,
        is_default,
        created_at,
        last_at,
        model_profile,
        unread: None,
        last_message: None,
    }
}
