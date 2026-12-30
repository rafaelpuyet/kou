use std::path::PathBuf;

use serde_json::{Value, json};

pub struct SpawnOptions {
    pub cwd: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessInfo {
    pub session_id: String,
    pub pid: Option<u32>,
    pub command: String,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub output_chars: usize,
    pub completion_reason: Option<String>,
    pub kill_incomplete: bool,
}

impl ProcessInfo {
    pub fn to_json(&self) -> Value {
        let mut out = serde_json::Map::new();
        out.insert("session_id".to_owned(), json!(self.session_id));
        out.insert("pid".to_owned(), json!(self.pid));
        out.insert("command".to_owned(), json!(self.command));
        out.insert("running".to_owned(), json!(self.running));
        out.insert("exit_code".to_owned(), json!(self.exit_code));
        out.insert("started_at".to_owned(), json!(self.started_at));
        if let Some(ended) = &self.ended_at {
            out.insert("ended_at".to_owned(), json!(ended));
        }
        out.insert("output_chars".to_owned(), json!(self.output_chars));
        if let Some(reason) = &self.completion_reason {
            out.insert("completion_reason".to_owned(), json!(reason));
        }
        if self.kill_incomplete {
            out.insert("kill_incomplete".to_owned(), json!(true));
        }
        Value::Object(out)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessTarget {
    pub session_id: String,
    pub command: String,
    pub cwd: String,
}

#[derive(Debug, Clone)]
pub struct PollResult {
    pub info: ProcessInfo,
    pub output: String,
}

#[derive(Debug, Clone)]
pub struct LogResult {
    pub lines: Vec<String>,
    pub total: usize,
    pub info: ProcessInfo,
}

#[derive(Debug, Clone)]
pub struct WaitResult {
    pub info: ProcessInfo,
    pub output: String,
    pub timed_out: bool,
}
