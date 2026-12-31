//! Routine scripts: system shell execution, policy authorization and wake gates.
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};

use crate::tools::policy::{PermissionMode, Policy};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoutineScriptResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

#[derive(Debug, Clone)]
pub struct ScriptRunOptions {
    pub cwd: PathBuf,
    pub timeout_ms: u64,
    pub env: Vec<(String, String)>,
}

pub trait RoutineScriptRunner: Send + Sync {
    fn run(
        &self,
        script: String,
        opts: ScriptRunOptions,
    ) -> BoxFuture<'static, Result<RoutineScriptResult, String>>;
}

impl<F> RoutineScriptRunner for F
where
    F: Fn(String, ScriptRunOptions) -> BoxFuture<'static, Result<RoutineScriptResult, String>>
        + Send
        + Sync,
{
    fn run(
        &self,
        script: String,
        opts: ScriptRunOptions,
    ) -> BoxFuture<'static, Result<RoutineScriptResult, String>> {
        self(script, opts)
    }
}

pub fn script_failure_text(result: &RoutineScriptResult) -> String {
    let detail = if result.stderr.trim().is_empty() {
        result.stdout.trim()
    } else {
        result.stderr.trim()
    };
    let clipped: String = detail.chars().take(2000).collect();
    let suffix = if clipped.is_empty() {
        String::new()
    } else {
        format!(":\n{clipped}")
    };
    format!("Script failed (exit {}){suffix}", result.exit_code)
}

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

fn child_env(extra: &[(String, String)]) -> Vec<(String, String)> {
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
    let mut out: Vec<(String, String)> = Vec::new();
    for name in base {
        if let Ok(value) = std::env::var(name) {
            out.push(((*name).to_owned(), value));
        }
    }
    for (name, value) in extra {
        if BLOCKED
            .iter()
            .any(|blocked| blocked.eq_ignore_ascii_case(name))
        {
            continue;
        }
        out.retain(|(existing, _)| existing != name);
        out.push((name.clone(), value.clone()));
    }
    out.retain(|(name, _)| {
        !BLOCKED
            .iter()
            .any(|blocked| blocked.eq_ignore_ascii_case(name))
    });
    out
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

async fn execute_process(
    command: &str,
    args: &[String],
    opts: ScriptRunOptions,
) -> Result<RoutineScriptResult, String> {
    let mut cmd = Command::new(command);
    cmd.args(args)
        .current_dir(&opts.cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd.env_clear();
    for (name, value) in child_env(&opts.env) {
        cmd.env(name, value);
    }
    let mut child = cmd.spawn().map_err(|error| error.to_string())?;
    let pid = child.id();
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let stdout_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(out) = stdout.as_mut() {
            let _ = out.read_to_end(&mut buf).await;
        }
        buf
    });
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(err) = stderr.as_mut() {
            let _ = err.read_to_end(&mut buf).await;
        }
        buf
    });
    let status = if opts.timeout_ms == 0 {
        child.wait().await.map_err(|error| error.to_string())?
    } else {
        match tokio::time::timeout(Duration::from_millis(opts.timeout_ms), child.wait()).await {
            Ok(result) => result.map_err(|error| error.to_string())?,
            Err(_) => {
                kill_tree(pid, &mut child).await;
                stdout_task.abort();
                stderr_task.abort();
                return Err(format!(
                    "Command timed out: it exceeded the {} ms limit",
                    opts.timeout_ms
                ));
            }
        }
    };
    let out = stdout_task.await.unwrap_or_default();
    let err = stderr_task.await.unwrap_or_default();
    Ok(RoutineScriptResult {
        stdout: String::from_utf8_lossy(&out).into_owned(),
        stderr: String::from_utf8_lossy(&err).into_owned(),
        exit_code: status.code().unwrap_or(-1),
    })
}

pub fn default_script_runner() -> Arc<dyn RoutineScriptRunner> {
    Arc::new(|script: String, opts: ScriptRunOptions| {
        Box::pin(async move {
            let (shell, args) = system_shell(&script);
            execute_process(&shell, &args, opts).await
        }) as BoxFuture<'static, Result<RoutineScriptResult, String>>
    })
}

/// Runs scripts through the same policy as the shell tool; fails closed without an auto verdict.
pub fn authorized_script_runner(
    policy: Option<&Policy>,
    runner: Arc<dyn RoutineScriptRunner>,
) -> Arc<dyn RoutineScriptRunner> {
    let policy = policy.cloned();
    Arc::new(move |script: String, opts: ScriptRunOptions| {
        let policy = policy.clone();
        let runner = runner.clone();
        Box::pin(async move {
            let Some(policy) = policy else {
                return Err("routine script has no permission policy".to_owned());
            };
            let args = serde_json::json!({ "command": script, "cwd": opts.cwd.to_string_lossy() });
            let verdict = policy.check("bash", Some(&args));
            if verdict.mode != PermissionMode::Auto {
                return Err(format!("routine script denied: {}", verdict.reason));
            }
            runner.run(script, opts).await
        }) as BoxFuture<'static, Result<RoutineScriptResult, String>>
    })
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WakeGate {
    pub wake: bool,
    pub prompt: Option<String>,
    pub skills: Option<Vec<String>>,
}

/// Returns false only when the last non-empty stdout line is JSON `{"wakeAgent": false}`.
pub fn parse_wake_gate(script_output: &str) -> WakeGate {
    let lines: Vec<&str> = script_output
        .split(['\n', '\r'])
        .filter(|line| !line.trim().is_empty())
        .collect();
    let Some(last) = lines.last() else {
        return WakeGate {
            wake: true,
            ..WakeGate::default()
        };
    };
    let Ok(Value::Object(object)) = serde_json::from_str::<Value>(last.trim()) else {
        return WakeGate {
            wake: true,
            ..WakeGate::default()
        };
    };
    match object.get("wakeAgent") {
        Some(Value::Bool(false)) => WakeGate {
            wake: false,
            ..WakeGate::default()
        },
        Some(Value::Bool(true)) => WakeGate {
            wake: true,
            prompt: object
                .get("prompt")
                .and_then(Value::as_str)
                .map(str::to_owned),
            skills: object.get("skills").and_then(Value::as_array).map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            }),
        },
        _ => WakeGate {
            wake: true,
            ..WakeGate::default()
        },
    }
}
