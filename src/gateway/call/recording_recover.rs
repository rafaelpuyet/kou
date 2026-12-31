//! Rebuilds a call that a crash cut from the tracks and transcript left on disk.
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};

use kou_protocol::CallTurn;
use serde_json::Value;

use super::recording::{
    BYTES_PER_MS, CallFiles, byte_js_round, drop_tracks, encode_tracks, end_call_record, files_of,
};

pub struct RecoveredCall {
    pub id: String,
    pub started_at: i64,
    pub ended_at: i64,
    pub initiator: String,
    pub chat_session_id: Option<String>,
    pub turns: Vec<CallTurn>,
    pub audio: &'static str,
    pub ending: &'static str,
    data_dir: PathBuf,
    path: Option<PathBuf>,
    heard_ms: i64,
    files: CallFiles,
}

impl RecoveredCall {
    pub fn settle(&self) {
        let _ = end_call_record(
            &self.data_dir,
            &self.id,
            self.ended_at,
            self.heard_ms,
            self.path.as_deref(),
        );
        if self.path.is_some() {
            drop_tracks(&self.files);
        }
    }
}

pub fn recover_call(
    data_dir: &Path,
    id: &str,
    started_at: i64,
    initiator: &str,
) -> Result<RecoveredCall, String> {
    let files = files_of(data_dir, id);
    let lines: Vec<String> = if files.turns.exists() {
        fs::read_to_string(&files.turns)
            .map_err(|error| error.to_string())?
            .split('\n')
            .map(str::to_owned)
            .collect()
    } else {
        Vec::new()
    };
    let rows: Vec<Value> = lines
        .iter()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect();
    let chat_session_id = rows
        .iter()
        .find_map(|row| row.get("chatSessionId").and_then(Value::as_str))
        .map(str::to_owned);
    let turns: Vec<CallTurn> = rows
        .iter()
        .filter(|row| row.get("role").and_then(Value::as_str).is_some())
        .filter_map(|row| serde_json::from_value::<CallTurn>(row.clone()).ok())
        .collect();
    let sizes: Vec<Option<u64>> = [&files.mic, &files.voice]
        .iter()
        .map(|path| fs::metadata(path).ok().map(|meta| meta.len()))
        .collect();
    let length = sizes
        .iter()
        .map(|size| size.unwrap_or(0) - size.unwrap_or(0) % 2)
        .max()
        .unwrap_or(0) as usize;
    let heard_ms = byte_js_round(length as f64 / BYTES_PER_MS as f64);
    let mut path = None;
    if length > 0 && sizes.iter().all(Option::is_some) {
        for track in [&files.mic, &files.voice] {
            if let Ok(file) = OpenOptions::new().write(true).open(track) {
                let _ = file.set_len(length as u64);
            }
        }
        if let Ok(stored) = encode_tracks(data_dir, id, length) {
            path = Some(stored);
        }
    }
    let last_turn = turns
        .iter()
        .map(|turn| match turn {
            CallTurn::Said { at, .. } | CallTurn::Tool { at, .. } => *at,
        })
        .max()
        .unwrap_or(0);
    let ended_at = (started_at + heard_ms).max(last_turn);
    let unanswered = lines.is_empty() && sizes.iter().all(Option::is_none);
    Ok(RecoveredCall {
        id: id.to_owned(),
        started_at,
        ended_at,
        initiator: initiator.to_owned(),
        chat_session_id,
        turns,
        audio: if path.is_some() {
            "ready"
        } else {
            "incomplete"
        },
        ending: if unanswered {
            "unanswered"
        } else {
            "interrupted"
        },
        data_dir: data_dir.to_path_buf(),
        path,
        heard_ms,
        files,
    })
}
