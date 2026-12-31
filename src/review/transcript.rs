// Reviewer evidence lives in its own transcript, redacted and separate from the chat.
use std::path::PathBuf;
use std::sync::LazyLock;

use rand::Rng;
use regex::Regex;
use serde_json::Value;

use crate::agent::transcript::to_transcript_message;
use crate::llm::messages::ChatMessage;
use crate::session::{SessionError, SessionStore, TranscriptMessage, TranscriptRole};

static REDACTIONS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b",
        r"\bgsk_[A-Za-z0-9]{20,}\b",
        r"\bsk-ant-[A-Za-z0-9_-]{20,}\b",
        r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b",
        r"\b\d{6,}:[A-Za-z0-9_-]{30,}\b",
        r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b",
        r"(?i)\bBearer\s+[A-Za-z0-9._-]{8,}",
        r"(?i)\bBasic\s+[A-Za-z0-9+/=]{8,}",
        r"\bghp_[A-Za-z0-9]{20,}\b",
        r"\bgithub_pat_[A-Za-z0-9_]{20,}\b",
        r"\bAKIA[0-9A-Z]{16}\b",
        r#"(?i)(["']?(?:api[_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*)["']?[^\s"',;}]{8,}["']?"#,
    ]
    .iter()
    .map(|pattern| Regex::new(pattern).expect("redaction regex"))
    .collect()
});

static URL_CREDENTIALS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(https?://)[^/\s:@]+:[^/\s@]+@").expect("url credentials regex")
});
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b").expect("email regex")
});
static SECRET_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(authorization|password|secret|token|api[_-]?key|cookie)$")
        .expect("secret key regex")
});

pub fn redact(text: &str) -> String {
    let mut out = URL_CREDENTIALS.replace_all(text, "[REDACTED]").into_owned();
    for pattern in REDACTIONS.iter() {
        out = pattern.replace_all(&out, "[REDACTED]").into_owned();
    }
    EMAIL.replace_all(&out, "[REDACTED]").into_owned()
}

fn redact_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, item)| {
                    let next = if SECRET_KEY.is_match(key) {
                        Value::String("[REDACTED]".to_owned())
                    } else {
                        redact_value(item)
                    };
                    (key.clone(), next)
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(redact_value).collect()),
        Value::String(text) => Value::String(redact(text)),
        other => other.clone(),
    }
}

fn redact_raw(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    match serde_json::from_str::<Value>(raw) {
        Ok(value) => Some(serde_json::to_string(&redact_value(&value)).unwrap_or_default()),
        Err(_) => Some(redact(raw)),
    }
}

fn review_id() -> String {
    let mut rng = rand::rng();
    let mut bytes = [0u8; 16];
    rng.fill(&mut bytes);
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("review-{hex}")
}

/// Keeps reviewer evidence separate from the conversation and its context window.
pub struct ReviewTranscript {
    data_dir: PathBuf,
    id: String,
    source: Option<String>,
    model: String,
    reason: String,
    started: bool,
}

impl ReviewTranscript {
    pub fn new(
        data_dir: PathBuf,
        source: Option<String>,
        model: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        ReviewTranscript {
            data_dir,
            id: review_id(),
            source,
            model: model.into(),
            reason: reason.into(),
            started: false,
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn append(&mut self, messages: &[ChatMessage]) -> Result<usize, SessionError> {
        let mut rows: Vec<TranscriptMessage> = Vec::new();
        if !self.started {
            let mut header = serde_json::Map::new();
            if let Some(source) = &self.source {
                header.insert("source".to_owned(), Value::String(source.clone()));
            }
            header.insert("model".to_owned(), Value::String(self.model.clone()));
            header.insert("reason".to_owned(), Value::String(self.reason.clone()));
            rows.push(TranscriptMessage::new(
                TranscriptRole::System,
                redact(&Value::Object(header).to_string()),
            ));
        }
        for message in messages {
            if !matches!(
                message,
                ChatMessage::Assistant { .. }
                    | ChatMessage::Tool { .. }
                    | ChatMessage::ToolResult { .. }
            ) {
                continue;
            }
            let row = to_transcript_message(message);
            rows.push(TranscriptMessage {
                role: row.role,
                content: redact(&row.content),
                name: None,
                at: None,
                raw: redact_raw(row.raw.as_deref()),
            });
        }
        let db = crate::storage::open_db(&self.data_dir).map_err(SessionError::Storage)?;
        let store = SessionStore::open(db);
        let count = store.append_messages(&self.id, &rows)?;
        self.started = true;
        Ok(count)
    }
}
