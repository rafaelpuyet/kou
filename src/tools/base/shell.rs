use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};

use crate::tools::registry::{Tool, ToolError, ToolOutput};

use super::text::truncate;
use super::{Shared, ok_json, optional_bool, optional_positive_int, string_field};

const DEFAULT_EXEC_TIMEOUT_MS: u64 = 30_000;
const MAX_EXEC_TIMEOUT_MS: u64 = 120_000;
const TIMEOUT_OUTPUT_CAP: usize = 50_000;

#[cfg(windows)]
const POWERSHELL_UTF8: &str =
    "try{[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{};";

#[cfg(windows)]
fn powershell_keeps_script(command: &str) -> bool {
    let trimmed = command.trim_start();
    if trimmed.starts_with('#') {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("using")
        && rest.chars().next().is_some_and(char::is_whitespace)
    {
        return true;
    }
    if let Some(rest) = lower.strip_prefix("param")
        && rest.trim_start().starts_with('(')
    {
        return true;
    }
    lower.starts_with("[cmdletbinding")
}

fn system_shell(command: &str) -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        let script = if powershell_keeps_script(command) {
            command.to_owned()
        } else {
            format!("{POWERSHELL_UTF8}{command}")
        };
        (
            "powershell.exe".to_owned(),
            vec![
                "-NoProfile".to_owned(),
                "-NonInteractive".to_owned(),
                "-Command".to_owned(),
                script,
            ],
        )
    }
    #[cfg(not(windows))]
    {
        ("bash".to_owned(), vec!["-c".to_owned(), command.to_owned()])
    }
}

fn child_env() -> Vec<(String, String)> {
    const BLOCKED: [&str; 3] = ["KOU_VAULT_KEY", "KOU_BROWSER_CDP", "KOU_PROVIDERS"];
    let base: &[&str] = if cfg!(windows) {
        &[
            "PATH",
            "HOME",
            "USERPROFILE",
            "HOMEDRIVE",
            "HOMEPATH",
            "USER",
            "SHELL",
            "LANG",
            "LC_ALL",
            "TERM",
            "TMPDIR",
            "TEMP",
            "TMP",
            "DATA_DIR",
            "TZ",
            "NODE_ENV",
            "SystemRoot",
            "SystemDrive",
            "PATHEXT",
            "ComSpec",
            "APPDATA",
            "LOCALAPPDATA",
            "ProgramData",
            "ProgramFiles",
            "windir",
            "NUMBER_OF_PROCESSORS",
            "OS",
        ]
    } else {
        &[
            "PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "DATA_DIR", "TZ",
            "NODE_ENV",
        ]
    };
    let mut names: Vec<String> = base.iter().map(|name| (*name).to_owned()).collect();
    if let Ok(extra) = std::env::var("KOU_EXEC_ENV") {
        for name in extra.split(',') {
            let name = name.trim();
            if !name.is_empty() {
                names.push(name.to_owned());
            }
        }
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for name in names {
        if BLOCKED
            .iter()
            .any(|blocked| blocked.eq_ignore_ascii_case(&name))
        {
            continue;
        }
        if out.iter().any(|(existing, _)| existing == &name) {
            continue;
        }
        if let Ok(value) = std::env::var(&name) {
            out.push((name, value));
        }
    }
    out
}

struct ProcessGuard {
    pid: Option<u32>,
    armed: bool,
}

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(pid) = self.pid else {
            return;
        };
        if cfg!(windows) {
            let _ = std::process::Command::new("taskkill")
                .args(["/pid", &pid.to_string(), "/t", "/f"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        } else {
            let _ = std::process::Command::new("kill")
                .args(["-9", &format!("-{pid}")])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
    }
}

async fn kill_tree(pid: Option<u32>, child: &mut Child) {
    #[cfg(windows)]
    if let Some(pid) = pid {
        let mut taskkill = Command::new("taskkill");
        taskkill
            .args(["/pid", &pid.to_string(), "/t", "/f"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = tokio::time::timeout(Duration::from_secs(2), taskkill.status()).await;
    }
    #[cfg(not(windows))]
    if let Some(pid) = pid {
        let _ = std::process::Command::new("kill")
            .args(["-9", &format!("-{pid}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
}

fn timeout_error(
    cmd: &str,
    args: &[String],
    timeout_ms: u64,
    stdout: &str,
    stderr: &str,
) -> String {
    let mut args_display = args.join(" ");
    #[cfg(windows)]
    {
        args_display = args_display.replace(POWERSHELL_UTF8, "");
    }
    let partial = |label: &str, text: &str| {
        let body = text.trim();
        let content = if body.is_empty() {
            "(empty)".to_owned()
        } else {
            truncate(text.trim_end(), TIMEOUT_OUTPUT_CAP)
        };
        format!("{label}:\n{content}")
    };
    [
        format!("Command timed out: it exceeded the {timeout_ms} ms limit ({cmd} {args_display})"),
        "exit code: none (killed)".to_owned(),
        partial("partial stdout", stdout),
        partial("partial stderr", stderr),
    ]
    .join("\n")
}

pub(crate) struct BashTool {
    pub(crate) shared: Shared,
}

impl Tool for BashTool {
    fn name(&self) -> &str {
        "bash"
    }

    fn description(&self) -> String {
        "Executes a command via system shell (bash / powershell). Prefer read, search_files, write and edit for files; the shell is for programs, pipelines and builds. Before deleting anything, verify exactly what will be removed and that it is what the person asked to remove; never delete unsolicited files. If a deletion is destructive or ambiguous, ask the person for textual confirmation first. With background=true it spawns detached and returns a session_id for process_manage.".to_owned()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "description": {"type": "string", "maxLength": 90, "description": "What this command does, in 5 to 10 words. The person reads this instead of the command"},
                "command": {"type": "string", "minLength": 1, "maxLength": 8000, "description": "Full shell command"},
                "timeoutMs": {"type": "integer", "exclusiveMinimum": 0, "maximum": MAX_EXEC_TIMEOUT_MS, "default": DEFAULT_EXEC_TIMEOUT_MS},
                "cwd": {"type": "string", "default": ".", "description": "Directory relative to DATA_DIR or absolute"},
                "background": {"type": "boolean", "default": false, "description": "Run detached; manage with process_manage"}
            },
            "required": ["command"]
        })
    }

    fn approval_args(&self, args: &Value, data_dir: Option<&Path>) -> Value {
        let command = args
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let background = args
            .get("background")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let raw_cwd = args
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(".");
        let cwd = match data_dir {
            Some(dir) => crate::memory::path_util::resolve_from(dir, Path::new(raw_cwd))
                .to_string_lossy()
                .into_owned(),
            None => raw_cwd.to_owned(),
        };
        json!({"cwd": cwd, "background": background, "command": command})
    }

    fn run<'a>(&'a self, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let raw_command = string_field(&args, "command")?;
            let command = raw_command.trim();
            if command.is_empty() {
                return Err(ToolError::Failed(
                    "bash requires non-empty command".to_owned(),
                ));
            }
            if command.chars().count() > 8000 {
                return Err(ToolError::Failed(
                    "command must be at most 8000 characters".to_owned(),
                ));
            }
            if optional_bool(&args, "background", false)? {
                return Err(ToolError::Failed(
                    "background bash requires a process registry".to_owned(),
                ));
            }
            let timeout_ms = match optional_positive_int(&args, "timeoutMs")? {
                Some(timeout) if timeout as u64 <= MAX_EXEC_TIMEOUT_MS => timeout as u64,
                Some(_) => {
                    return Err(ToolError::Failed(format!(
                        "timeoutMs must be at most {MAX_EXEC_TIMEOUT_MS}"
                    )));
                }
                None => DEFAULT_EXEC_TIMEOUT_MS,
            };
            let input_cwd = match args.get("cwd") {
                None | Some(Value::Null) => ".",
                Some(Value::String(cwd)) => cwd.as_str(),
                Some(_) => return Err(ToolError::Failed("cwd must be a string".to_owned())),
            };
            let cwd = self.shared.resolve_readable(input_cwd)?;
            let is_directory = fs::metadata(&cwd)
                .map(|meta| meta.is_dir())
                .unwrap_or(false);
            if !is_directory {
                return Err(ToolError::Failed(format!(
                    "bash cwd is not a directory: {input_cwd}"
                )));
            }

            let (shell, shell_args) = system_shell(command);
            let mut process = Command::new(&shell);
            process
                .args(&shell_args)
                .current_dir(PathBuf::from(&cwd))
                .env_clear()
                .envs(child_env())
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            let mut child = process.spawn().map_err(|error| {
                let message = error.to_string();
                if error.kind() == std::io::ErrorKind::NotFound
                    || message.to_ascii_uppercase().contains("ENOENT")
                {
                    ToolError::Failed(format!("system shell missing ({shell}): {message}"))
                } else {
                    ToolError::Failed(message)
                }
            })?;
            let pid = child.id();
            let mut guard = ProcessGuard { pid, armed: true };
            let mut stdout_pipe = child.stdout.take();
            let mut stderr_pipe = child.stderr.take();
            let stdout_task = tokio::spawn(async move {
                let mut buffer = Vec::new();
                if let Some(pipe) = stdout_pipe.as_mut() {
                    let _ = pipe.read_to_end(&mut buffer).await;
                }
                buffer
            });
            let stderr_task = tokio::spawn(async move {
                let mut buffer = Vec::new();
                if let Some(pipe) = stderr_pipe.as_mut() {
                    let _ = pipe.read_to_end(&mut buffer).await;
                }
                buffer
            });

            let waited =
                tokio::time::timeout(Duration::from_millis(timeout_ms), child.wait()).await;
            match waited {
                Err(_) => {
                    guard.armed = false;
                    kill_tree(pid, &mut child).await;
                    let stdout_bytes = stdout_task.await.unwrap_or_default();
                    let stderr_bytes = stderr_task.await.unwrap_or_default();
                    let stdout = String::from_utf8_lossy(&stdout_bytes).into_owned();
                    let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();
                    Err(ToolError::Failed(timeout_error(
                        &shell,
                        &shell_args,
                        timeout_ms,
                        &stdout,
                        &stderr,
                    )))
                }
                Ok(Err(error)) => {
                    guard.armed = false;
                    kill_tree(pid, &mut child).await;
                    Err(ToolError::Failed(error.to_string()))
                }
                Ok(Ok(status)) => {
                    guard.armed = false;
                    let stdout_bytes = stdout_task.await.unwrap_or_default();
                    let stderr_bytes = stderr_task.await.unwrap_or_default();
                    let stdout = String::from_utf8_lossy(&stdout_bytes).into_owned();
                    let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();
                    ok_json(json!({
                        "shell": shell,
                        "command": command,
                        "exit_code": status.code().unwrap_or(0),
                        "stdout": truncate(&stdout, TIMEOUT_OUTPUT_CAP),
                        "stderr": truncate(&stderr, TIMEOUT_OUTPUT_CAP),
                    }))
                }
            }
        })
    }
}
