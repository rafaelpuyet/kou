// Confirmed writes made during one review and the receipts that keep retries idempotent.
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rusqlite::params;
use serde_json::Value;

use crate::llm::messages::ChatMessage;

use super::self_review::{ReceiptMap, confirmed_write};
use super::transcript::{ReviewTranscript, redact};

struct TrackerState {
    receipts: ReceiptMap,
    writes: Vec<String>,
}

pub(super) fn lock_mutex<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn fingerprint(tool_name: &str, input: &Value) -> String {
    let encoded = serde_json::to_string(&(tool_name, input)).unwrap_or_default();
    crate::memory::sha256_hex(&encoded)
}

#[derive(Clone)]
pub struct ReviewTracker {
    state: Arc<Mutex<TrackerState>>,
    transcript: Arc<Mutex<ReviewTranscript>>,
    target_roots: Arc<Vec<PathBuf>>,
    data_dir: Arc<PathBuf>,
    session_id: Arc<String>,
    last_id: i64,
}

impl ReviewTracker {
    pub(super) fn new(
        data_dir: PathBuf,
        session_id: String,
        last_id: i64,
        target_roots: Vec<PathBuf>,
        receipts: ReceiptMap,
        transcript: ReviewTranscript,
    ) -> Self {
        let writes = receipts.values().cloned().collect();
        ReviewTracker {
            state: Arc::new(Mutex::new(TrackerState { receipts, writes })),
            transcript: Arc::new(Mutex::new(transcript)),
            target_roots: Arc::new(target_roots),
            data_dir: Arc::new(data_dir),
            session_id: Arc::new(session_id),
            last_id,
        }
    }

    pub fn already_applied(&self, tool_name: &str, input: &Value) -> Option<String> {
        let key = fingerprint(tool_name, input);
        lock_mutex(&self.state).receipts.get(&key).cloned()
    }

    /// Confirms a tool result, remembers it and persists its receipt while the review is pending.
    pub fn record_write(&self, tool_name: &str, input: &Value, result: &Value) -> Option<String> {
        let key = fingerprint(tool_name, input);
        if let Some(previous) = lock_mutex(&self.state).receipts.get(&key) {
            return Some(previous.clone());
        }
        let entry = confirmed_write(tool_name, result, &self.target_roots)?;
        let receipts_json = {
            let mut state = lock_mutex(&self.state);
            if !state.writes.contains(&entry) {
                state.writes.push(entry.clone());
            }
            state.receipts.insert(key, redact(&entry));
            if self.last_id != 0 {
                serde_json::to_string(&state.receipts).ok()
            } else {
                None
            }
        };
        if let Some(json) = receipts_json {
            let session = self.session_id.as_str();
            let _ = crate::storage::with_db(&self.data_dir, |db| {
                db.execute(
                    "UPDATE review_pending SET writes=?1 WHERE session=?2 AND last_id=?3",
                    params![json, session, self.last_id],
                )?;
                Ok(())
            });
        }
        Some(entry)
    }

    pub fn record_steps(&self, messages: &[ChatMessage]) -> Result<usize, String> {
        lock_mutex(&self.transcript)
            .append(messages)
            .map_err(|error| error.to_string())
    }

    pub fn writes(&self) -> Vec<String> {
        lock_mutex(&self.state).writes.clone()
    }
}
