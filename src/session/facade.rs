//! Facade for one transcript: cursor initialization and finished turn persistence.
use std::sync::Arc;

use super::store::SessionStore;
use super::types::{SessionError, TranscriptMessage};

pub struct Session {
    store: Arc<SessionStore>,
    agent_id: String,
}

impl Session {
    pub fn new(store: Arc<SessionStore>, agent_id: impl Into<String>) -> Self {
        Session {
            store,
            agent_id: agent_id.into(),
        }
    }

    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    /// Cursor = index of the first transcript entry no longer in the prompt.
    pub fn init_cursor(&self) -> Result<i64, SessionError> {
        self.store.meta(&self.agent_id).map(|meta| meta.cursor)
    }

    /// Persists a finished turn; compaction owns the cursor.
    pub fn record_turn(
        &self,
        messages: &[TranscriptMessage],
        session_id: Option<&str>,
    ) -> Result<usize, SessionError> {
        if messages.is_empty() {
            return Ok(0);
        }
        self.store
            .append_messages(session_id.unwrap_or(&self.agent_id), messages)
    }
}
