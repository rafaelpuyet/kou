use std::io::{Read, Write};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use rand::Rng;

use super::system::{IncrementalUtf8, child_env, now_iso, strip_ansi, system_shell, tail_chars};

/// Rolling output buffer cap (chars).
const MAX_PROCESS_OUTPUT_CHARS: usize = 200_000;
/// Chars returned by `wait`.
const WAIT_OUTPUT_CHARS: usize = 2_000;
const KEEP_FINISHED: usize = 50;
pub use super::types::{
    LogResult, PollResult, ProcessInfo, ProcessTarget, SpawnOptions, WaitResult,
};

struct EntryState {
    stdout: IncrementalUtf8,
    stderr: IncrementalUtf8,
    buffer: String,
    running: bool,
    exit_code: Option<i32>,
    completion_reason: Option<String>,
    terminated: bool,
    started_at: String,
    ended_at: Option<String>,
    poll_cursor: usize,
}

struct Entry {
    id: String,
    command: String,
    cwd: String,
    pid: Option<u32>,
    stdin: Mutex<Option<ChildStdin>>,
    state: Mutex<EntryState>,
    stdin_closed: Mutex<bool>,
}

impl Entry {
    fn info(&self) -> ProcessInfo {
        let state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        ProcessInfo {
            session_id: self.id.clone(),
            pid: self.pid,
            command: self.command.clone(),
            running: state.running,
            exit_code: state.exit_code,
            started_at: state.started_at.clone(),
            ended_at: state.ended_at.clone(),
            output_chars: state.buffer.chars().count(),
            completion_reason: state.completion_reason.clone(),
            kill_incomplete: false,
        }
    }

    fn append(&self, chunk: &[u8], stderr: bool, max_chars: usize) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let text = if stderr {
            state.stderr.push(chunk)
        } else {
            state.stdout.push(chunk)
        };
        if text.is_empty() {
            return;
        }
        state.buffer.push_str(&text);
        let count = state.buffer.chars().count();
        if count > max_chars {
            let removed_chars = count - max_chars;
            let cut = state
                .buffer
                .char_indices()
                .nth(removed_chars)
                .map(|(index, _)| index)
                .unwrap_or(state.buffer.len());
            state.buffer.drain(..cut);
            state.poll_cursor = state.poll_cursor.saturating_sub(cut);
        }
    }

    fn finish(&self, code: i32) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.running {
            return;
        }
        let tail = format!("{}{}", state.stdout.finish(), state.stderr.finish());
        if !tail.is_empty() {
            state.buffer.push_str(&tail);
        }
        state.running = false;
        state.exit_code = Some(code);
        state.completion_reason = Some(if state.terminated {
            "killed".to_owned()
        } else {
            "exited".to_owned()
        });
        state.ended_at = Some(now_iso());
    }

    fn is_running(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .running
    }
}

pub struct ProcessRegistry {
    entries: Mutex<Vec<Arc<Entry>>>,
    max_chars: usize,
}

impl Default for ProcessRegistry {
    fn default() -> Self {
        ProcessRegistry::new()
    }
}

impl ProcessRegistry {
    pub fn new() -> Self {
        ProcessRegistry {
            entries: Mutex::new(Vec::new()),
            max_chars: MAX_PROCESS_OUTPUT_CHARS,
        }
    }

    fn entries(&self) -> std::sync::MutexGuard<'_, Vec<Arc<Entry>>> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn prune_finished(&self) {
        let mut entries = self.entries();
        let finished: Vec<usize> = entries
            .iter()
            .enumerate()
            .filter(|(_, entry)| !entry.is_running())
            .map(|(index, _)| index)
            .collect();
        if finished.len() <= KEEP_FINISHED {
            return;
        }
        let excess = finished.len() - KEEP_FINISHED;
        for index in finished.into_iter().take(excess).rev() {
            entries.remove(index);
        }
    }

    fn make_id() -> String {
        let mut bytes = [0u8; 6];
        rand::rng().fill(&mut bytes);
        let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        format!("proc_{hex}")
    }

    pub fn spawn(&self, command: &str, opts: SpawnOptions) -> Result<ProcessInfo, String> {
        self.prune_finished();
        let (shell, args) = system_shell(command);
        let mut process = Command::new(&shell);
        process
            .args(&args)
            .current_dir(&opts.cwd)
            .env_clear()
            .envs(child_env())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            process.creation_flags(0x0800_0000);
        }
        let mut child = process
            .spawn()
            .map_err(|error| format!("could not start process: {error}"))?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let entry = Arc::new(Entry {
            id: Self::make_id(),
            command: command.to_owned(),
            cwd: opts.cwd.to_string_lossy().into_owned(),
            pid: Some(pid),
            stdin: Mutex::new(stdin),
            state: Mutex::new(EntryState {
                stdout: IncrementalUtf8::default(),
                stderr: IncrementalUtf8::default(),
                buffer: String::new(),
                running: true,
                exit_code: None,
                completion_reason: None,
                terminated: false,
                started_at: now_iso(),
                ended_at: None,
                poll_cursor: 0,
            }),
            stdin_closed: Mutex::new(false),
        });
        let max_chars = self.max_chars;
        let spawn_reader = |pipe: Option<Box<dyn Read + Send>>, is_stderr: bool| {
            let mut pipe = pipe?;
            let entry = entry.clone();
            Some(thread::spawn(move || {
                let mut chunk = [0u8; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(count) => entry.append(&chunk[..count], is_stderr, max_chars),
                    }
                }
            }))
        };
        let stdout_reader = spawn_reader(
            stdout.map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
            false,
        );
        let stderr_reader = spawn_reader(
            stderr.map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
            true,
        );
        let waiter_entry = entry.clone();
        thread::spawn(move || {
            let code = child
                .wait()
                .ok()
                .and_then(|status| status.code())
                .unwrap_or(-1);
            if let Some(handle) = stdout_reader {
                let _ = handle.join();
            }
            if let Some(handle) = stderr_reader {
                let _ = handle.join();
            }
            waiter_entry.finish(code);
        });
        let info = entry.info();
        self.entries().push(entry);
        Ok(info)
    }

    pub fn list(&self) -> Vec<ProcessInfo> {
        let entries = self.entries();
        entries.iter().map(|entry| entry.info()).collect()
    }

    fn resolve(&self, id_raw: &str) -> Result<Arc<Entry>, String> {
        let id = id_raw.trim();
        let entries = self.entries();
        if let Some(entry) = entries.iter().find(|entry| entry.id == id) {
            return Ok(entry.clone());
        }
        let prefixed = format!("proc_{id}");
        let matches: Vec<Arc<Entry>> = entries
            .iter()
            .filter(|entry| {
                entry.id == id || entry.id.starts_with(id) || entry.id.starts_with(&prefixed)
            })
            .cloned()
            .collect();
        match matches.len() {
            0 => Err(format!("process not found: {id}")),
            1 => Ok(matches[0].clone()),
            count => Err(format!("ambiguous process id: {id} ({count} matches)")),
        }
    }

    pub fn target(&self, id: &str) -> Result<ProcessTarget, String> {
        let entry = self.resolve(id)?;
        Ok(ProcessTarget {
            session_id: entry.id.clone(),
            command: entry.command.clone(),
            cwd: entry.cwd.clone(),
        })
    }

    pub fn poll(&self, id: &str) -> Result<PollResult, String> {
        let entry = self.resolve(id)?;
        let mut state = entry
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut cursor = state.poll_cursor.min(state.buffer.len());
        while cursor > 0 && !state.buffer.is_char_boundary(cursor) {
            cursor -= 1;
        }
        let output = strip_ansi(&state.buffer[cursor..]);
        state.poll_cursor = state.buffer.len();
        drop(state);
        Ok(PollResult {
            info: entry.info(),
            output,
        })
    }

    pub fn log(
        &self,
        id: &str,
        offset: Option<usize>,
        limit: Option<usize>,
    ) -> Result<LogResult, String> {
        let entry = self.resolve(id)?;
        let state = entry
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let all: Vec<&str> = state
            .buffer
            .split('\n')
            .map(|line| line.strip_suffix('\r').unwrap_or(line))
            .collect();
        let total = all.len();
        let lim = limit.unwrap_or(200).clamp(1, 5000);
        let off = offset.unwrap_or_else(|| total.saturating_sub(lim));
        let lines: Vec<String> = all
            .iter()
            .skip(off)
            .take(lim)
            .map(|line| strip_ansi(line))
            .collect();
        drop(state);
        Ok(LogResult {
            lines,
            total,
            info: entry.info(),
        })
    }

    pub async fn wait(&self, id: &str, timeout_secs: f64) -> Result<WaitResult, String> {
        let entry = self.resolve(id)?;
        let deadline = Instant::now() + Duration::from_secs_f64(timeout_secs.max(0.0));
        while entry.is_running() && Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            tokio::time::sleep(remaining.min(Duration::from_millis(20))).await;
        }
        let info = entry.info();
        let state = entry
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let output = strip_ansi(&tail_chars(&state.buffer, WAIT_OUTPUT_CHARS));
        let running = state.running;
        drop(state);
        Ok(WaitResult {
            info,
            output,
            timed_out: running,
        })
    }
}

#[path = "control.rs"]
mod control;
