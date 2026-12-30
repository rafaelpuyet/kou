//! Transport abstraction for the MCP JSON-RPC client and the real stdio transport.
use std::collections::BTreeMap;
use std::process::Stdio;

use futures_util::future::BoxFuture;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use super::client::McpError;
use super::config::McpServerConfig;

/// One JSON-RPC message pipe. Implementations are line-delimited or in-memory.
pub trait Transport: Send {
    fn send<'a>(&'a mut self, message: Value) -> BoxFuture<'a, Result<(), McpError>>;
    fn recv<'a>(&'a mut self) -> BoxFuture<'a, Result<Value, McpError>>;
    fn close<'a>(&'a mut self) -> BoxFuture<'a, Result<(), McpError>>;
}

const ALLOWED_ENV: [&str; 27] = [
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
];

const BLOCKED_ENV: [&str; 3] = ["KOU_VAULT_KEY", "KOU_BROWSER_CDP", "KOU_PROVIDERS"];

fn is_blocked_env(key: &str) -> bool {
    BLOCKED_ENV
        .iter()
        .any(|blocked| blocked.eq_ignore_ascii_case(key))
}

fn child_env(extra: Option<&BTreeMap<String, String>>) -> BTreeMap<String, String> {
    let mut names: Vec<String> = ALLOWED_ENV.iter().map(|name| (*name).to_owned()).collect();
    if let Ok(extra_names) = std::env::var("KOU_EXEC_ENV") {
        for name in extra_names.split(',') {
            let name = name.trim();
            if !name.is_empty() {
                names.push(name.to_owned());
            }
        }
    }
    let mut env = BTreeMap::new();
    for name in names {
        if is_blocked_env(&name) {
            continue;
        }
        if let Ok(value) = std::env::var(&name) {
            env.insert(name, value);
        }
    }
    if let Some(extra) = extra {
        for (key, value) in extra {
            if !is_blocked_env(key) {
                env.insert(key.clone(), value.clone());
            }
        }
    }
    env
}

/// Real transport: spawns the server command and frames newline-delimited JSON-RPC messages.
pub struct StdioTransport {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl StdioTransport {
    pub fn spawn(config: &McpServerConfig) -> Result<Self, McpError> {
        let command = config
            .command
            .as_deref()
            .ok_or_else(|| McpError::Transport("stdio MCP server has no command".to_owned()))?;
        let mut process = Command::new(command);
        process.args(config.args.as_deref().unwrap_or(&[]));
        if let Some(cwd) = &config.cwd {
            process.current_dir(cwd);
        }
        process.env_clear();
        for (key, value) in child_env(config.env.as_ref()) {
            process.env(key, value);
        }
        process
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = process.spawn().map_err(|error| {
            McpError::Transport(format!("failed to start \"{command}\": {error}"))
        })?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| McpError::Transport("MCP server stdin unavailable".to_owned()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| McpError::Transport("MCP server stdout unavailable".to_owned()))?;
        Ok(StdioTransport {
            child: Some(child),
            stdin: Some(stdin),
            stdout: BufReader::new(stdout),
        })
    }
}

impl Drop for StdioTransport {
    fn drop(&mut self) {
        self.stdin.take();
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
    }
}

impl Transport for StdioTransport {
    fn send<'a>(&'a mut self, message: Value) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async move {
            let stdin = self
                .stdin
                .as_mut()
                .ok_or_else(|| McpError::Transport("MCP server stdin is closed".to_owned()))?;
            let mut line = serde_json::to_string(&message)
                .map_err(|error| McpError::Protocol(error.to_string()))?;
            line.push('\n');
            stdin
                .write_all(line.as_bytes())
                .await
                .map_err(|error| McpError::Transport(format!("write failed: {error}")))?;
            stdin
                .flush()
                .await
                .map_err(|error| McpError::Transport(format!("flush failed: {error}")))?;
            Ok(())
        })
    }

    fn recv<'a>(&'a mut self) -> BoxFuture<'a, Result<Value, McpError>> {
        Box::pin(async move {
            let mut line = String::new();
            loop {
                line.clear();
                let read = self
                    .stdout
                    .read_line(&mut line)
                    .await
                    .map_err(|error| McpError::Transport(format!("read failed: {error}")))?;
                if read == 0 {
                    return Err(McpError::Transport(
                        "MCP server closed its output".to_owned(),
                    ));
                }
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                return serde_json::from_str(trimmed).map_err(|error| {
                    McpError::Protocol(format!("invalid JSON from MCP server: {error}"))
                });
            }
        })
    }

    fn close<'a>(&'a mut self) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async move {
            self.stdin.take();
            if let Some(mut child) = self.child.take() {
                let _ = child.start_kill();
                let _ = child.wait().await;
            }
            Ok(())
        })
    }
}
