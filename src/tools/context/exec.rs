//! Child process execution with a deadline, tree kill and partial output on a cut.
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use regex::Regex;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::env::child_env;
use super::text::truncate;

const TIMEOUT_OUTPUT_CAP: usize = 50_000;
const POWERSHELL_UTF8: &str =
    "try{[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{};";

static PS_HEAD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(?:#|using\s|param\s*\(|\[cmdletbinding)").expect("powershell head")
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellCommand {
    pub shell: String,
    pub args: Vec<String>,
}

/// The system shell for one command. Windows scripts keep `using`/`param` first.
pub fn system_shell(command: &str) -> ShellCommand {
    if !cfg!(windows) {
        return ShellCommand {
            shell: "bash".to_owned(),
            args: vec!["-c".to_owned(), command.to_owned()],
        };
    }
    let script = if PS_HEAD.is_match(command) {
        command.to_owned()
    } else {
        format!("{POWERSHELL_UTF8}{command}")
    };
    ShellCommand {
        shell: "powershell.exe".to_owned(),
        args: vec![
            "-NoProfile".to_owned(),
            "-NonInteractive".to_owned(),
            "-Command".to_owned(),
            script,
        ],
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct CommandTimeoutError(pub String);

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ExecError {
    #[error("{0}")]
    Timeout(CommandTimeoutError),
    #[error("The operation was aborted")]
    Aborted,
    #[error("{0}")]
    Failed(String),
}

#[derive(Debug, Clone)]
pub struct ExecOptions {
    pub cwd: PathBuf,
    pub timeout_ms: u64,
    pub max_buffer: Option<usize>,
    pub extra_env: BTreeMap<String, String>,
    pub abort: Option<Arc<AtomicBool>>,
}

impl ExecOptions {
    pub fn new(cwd: impl Into<PathBuf>) -> Self {
        ExecOptions {
            cwd: cwd.into(),
            timeout_ms: 0,
            max_buffer: None,
            extra_env: BTreeMap::new(),
            abort: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

fn partial(label: &str, text: &str) -> String {
    let body = text.trim();
    let shown = if body.is_empty() {
        "(empty)".to_owned()
    } else {
        truncate(text.trim_end(), TIMEOUT_OUTPUT_CAP)
    };
    format!("{label}:\n{shown}")
}

fn timeout_error(
    cmd: &str,
    args: &[String],
    timeout_ms: u64,
    stdout: &str,
    stderr: &str,
) -> CommandTimeoutError {
    let joined = args.join(" ").replace(POWERSHELL_UTF8, "");
    let message = [
        format!("Command timed out: it exceeded the {timeout_ms} ms limit ({cmd} {joined})"),
        "exit code: none (killed)".to_owned(),
        partial("partial stdout", stdout),
        partial("partial stderr", stderr),
    ]
    .join("\n");
    CommandTimeoutError(message)
}

fn kill_tree(pid: Option<u32>) {
    let Some(pid) = pid else {
        return;
    };
    if cfg!(windows) {
        let _ = std::process::Command::new("taskkill")
            .args(["/pid", &pid.to_string(), "/t", "/f"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        return;
    }
    let _ = std::process::Command::new("kill")
        .args(["-KILL", &format!("-{pid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

struct ProcessGuard {
    pid: Option<u32>,
    armed: bool,
}

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        if self.armed {
            kill_tree(self.pid);
        }
    }
}

fn aborted() -> ExecError {
    ExecError::Aborted
}

async fn read_stream<R: AsyncReadExt + Unpin>(mut reader: R) -> Vec<u8> {
    let mut bytes = Vec::new();
    let _ = reader.read_to_end(&mut bytes).await;
    bytes
}

async fn collect(
    tasks: (
        tokio::task::JoinHandle<Vec<u8>>,
        tokio::task::JoinHandle<Vec<u8>>,
    ),
) -> (String, String) {
    let out = tokio::time::timeout(Duration::from_millis(500), tasks.0)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    let err = tokio::time::timeout(Duration::from_millis(500), tasks.1)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    (
        String::from_utf8_lossy(&out).into_owned(),
        String::from_utf8_lossy(&err).into_owned(),
    )
}

/// The program that runs Node scripts. The desktop app passes its own, which is one when asked
/// to, so the computer does not need Node installed.
pub fn node_program() -> (String, Option<(String, String)>) {
    match std::env::var("KOU_NODE") {
        Ok(path) if !path.trim().is_empty() => (
            path,
            Some(("ELECTRON_RUN_AS_NODE".to_owned(), "1".to_owned())),
        ),
        _ => ("node".to_owned(), None),
    }
}

pub async fn run_exec_file(
    cmd: &str,
    args: &[String],
    options: &ExecOptions,
) -> Result<ExecResult, ExecError> {
    let env = child_env(&options.extra_env);
    let mut command = Command::new(cmd);
    command
        .args(args)
        .current_dir(&options.cwd)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    {
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .map_err(|error| ExecError::Failed(error.to_string()))?;
    let pid = child.id();
    let mut guard = ProcessGuard { pid, armed: true };
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let out_task = tokio::spawn(read_stream(stdout));
    let err_task = tokio::spawn(read_stream(stderr));
    let deadline = (options.timeout_ms > 0)
        .then(|| tokio::time::Instant::now() + Duration::from_millis(options.timeout_ms));
    let status = loop {
        if let Ok(Some(status)) = child.try_wait() {
            break Some(status);
        }
        if options
            .abort
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::SeqCst))
        {
            guard.armed = false;
            kill_tree(pid);
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
            let _ = collect((out_task, err_task)).await;
            return Err(aborted());
        }
        if let Some(deadline) = deadline
            && tokio::time::Instant::now() >= deadline
        {
            break None;
        }
        let step = match deadline {
            Some(deadline) => deadline
                .saturating_duration_since(tokio::time::Instant::now())
                .min(Duration::from_millis(20)),
            None => Duration::from_millis(20),
        };
        tokio::time::sleep(step.max(Duration::from_millis(1))).await;
    };
    if status.is_none() {
        guard.armed = false;
        kill_tree(pid);
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
        let (stdout, stderr) = collect((out_task, err_task)).await;
        return Err(ExecError::Timeout(timeout_error(
            cmd,
            args,
            options.timeout_ms,
            &stdout,
            &stderr,
        )));
    }
    guard.armed = false;
    let (stdout, stderr) = collect((out_task, err_task)).await;
    let max_buffer = options.max_buffer.unwrap_or(10 * 1024 * 1024);
    if stdout.len() > max_buffer || stderr.len() > max_buffer {
        let mut message = "stdout maxBuffer length exceeded".to_owned();
        let mut details = Vec::new();
        if !stdout.trim().is_empty() {
            details.push(format!(
                "partial stdout:\n{}",
                truncate(stdout.trim_end(), TIMEOUT_OUTPUT_CAP)
            ));
        }
        if !stderr.trim().is_empty() {
            details.push(format!(
                "partial stderr:\n{}",
                truncate(stderr.trim_end(), TIMEOUT_OUTPUT_CAP)
            ));
        }
        if !details.is_empty() {
            message = format!("{message}\n{}", details.join("\n"));
        }
        return Err(ExecError::Failed(message));
    }
    Ok(ExecResult {
        stdout,
        stderr,
        exit_code: status.and_then(|status| status.code()).unwrap_or(0),
    })
}
