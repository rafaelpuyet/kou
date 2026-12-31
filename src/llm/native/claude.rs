//! Runs the Claude Code installed on this machine, unmodified and with the plan the person signed in with.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::stream::BoxStream;
use serde_json::json;

use super::claude_history::{claude_turns, split_turns, transcript_of};
use super::claude_stream::ClaudeStream;
use super::client::{
    NativeClientId, NativeEvent, NativeFailure, NativeRequest, NativeSession, NativeToolResult,
    native_error, random_uuid,
};
use super::process::{
    Program, ProgramOptions, find_program, private_folder, start_program, watch_exit,
};
use super::tool_server::{ToolServer, client_tool_name, serve_tools};
use crate::llm::stream::StreamError;

const TOKEN_VARIABLE: &str = "KOU_TOOLS_TOKEN";
const STATUS_TIMEOUT_MS: u64 = 15_000;
const LEVELS: [&str; 4] = ["low", "medium", "high", "xhigh"];
const MODELS: [&str; 4] = ["opus", "sonnet", "haiku", "fable"];
const KEPT: [&str; 9] = [
    "CLAUDE_CONFIG_DIR",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
];
const SETTINGS: [(&str, &str); 17] = [
    ("DISABLE_AUTO_COMPACT", "1"),
    ("DISABLE_AUTOUPDATER", "1"),
    ("CLAUDE_CODE_MAX_RETRIES", "0"),
    ("CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK", "1"),
    ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
    ("CLAUDE_CODE_DISABLE_TERMINAL_TITLE", "1"),
    ("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1"),
    ("CLAUDE_CODE_DISABLE_CLAUDE_MDS", "1"),
    // A path written with @ would be read by the client itself, past the permissions of the harness.
    ("CLAUDE_CODE_DISABLE_ATTACHMENTS", "1"),
    ("CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO", "1"),
    ("CLAUDE_CODE_DISABLE_CURRENT_DATE", "1"),
    ("ENABLE_TOOL_SEARCH", "false"),
    ("CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH", "1000000"),
    ("MAX_MCP_OUTPUT_TOKENS", "1000000"),
    ("MCP_TOOL_TIMEOUT", "100000000"),
    ("CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT", "0"),
    ("CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS", "0"),
];

#[derive(Debug, Clone, Default)]
pub struct ClaudeOptions {
    pub program: Option<PathBuf>,
    /// Added last to the environment of the client.
    pub env: BTreeMap<String, String>,
}

/// An inherited key or address would take the place of the plan.
fn client_env(
    options: &ClaudeOptions,
    extra: BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let base: BTreeMap<String, String> = crate::tools::context::child_env(&BTreeMap::new())
        .into_iter()
        .filter(|(name, _)| {
            let upper = name.to_ascii_uppercase();
            !upper.starts_with("ANTHROPIC") && !upper.starts_with("CLAUDE")
        })
        .collect();
    let mut values = base;
    for name in KEPT {
        if let Some(value) = std::env::var(name).ok().filter(|value| !value.is_empty()) {
            values.insert(name.to_owned(), value);
        }
    }
    for (name, value) in SETTINGS {
        values.insert(name.to_owned(), value.to_owned());
    }
    values.extend(extra);
    values.extend(options.env.clone());
    values
}

pub(super) struct Session {
    pub(super) stream: Arc<ClaudeStream>,
    pub(super) tools: Arc<Mutex<Option<Arc<ToolServer>>>>,
    pub(super) program: Arc<Mutex<Option<Arc<Program>>>>,
    pub(super) files: Arc<Mutex<Option<PathBuf>>>,
    pub(super) writer: Arc<Mutex<Option<tokio::sync::mpsc::UnboundedSender<String>>>>,
    pub(super) closed: AtomicBool,
}

impl Session {
    fn fail(&self, error: StreamError) {
        self.stream.fail(error);
    }

    fn remove_files(&self) {
        let path = self.files.lock().ok().and_then(|mut guard| guard.take());
        let Some(path) = path else {
            return;
        };
        tokio::spawn(async move {
            for attempt in 0..10 {
                if std::fs::remove_dir_all(&path).is_ok() || !path.exists() {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                let _ = attempt;
            }
        });
    }

    fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.fail(native_error(
            NativeClientId::Claude,
            NativeFailure::Failed,
            "The Claude session was closed.",
        ));
        if let Some(tools) = self.tools.lock().ok().and_then(|guard| guard.clone()) {
            tools.close();
        }
        if let Some(sender) = self.writer.lock().ok().and_then(|mut guard| guard.take()) {
            drop(sender);
        }
        let running = self.program.lock().ok().and_then(|mut guard| guard.take());
        match running {
            Some(program) => program.stop(),
            None => self.remove_files(),
        }
    }

    async fn launch(&self, request: NativeRequest, options: ClaudeOptions) {
        let program_path = options.program.clone().or_else(|| find_program("claude"));
        let Some(program_path) = program_path else {
            self.fail(native_error(
                NativeClientId::Claude,
                NativeFailure::Missing,
                "Claude Code is not installed on this computer.",
            ));
            return;
        };
        let tools = if !request.tools.is_empty() {
            match serve_tools(&request.tools, None).await {
                Ok(server) => Some(server),
                Err(_) => {
                    self.fail(native_error(
                        NativeClientId::Claude,
                        NativeFailure::Failed,
                        "Claude Code could not be prepared.",
                    ));
                    return;
                }
            }
        } else {
            None
        };
        if let Ok(mut guard) = self.tools.lock() {
            *guard = tools.clone();
        }
        if self.closed.load(Ordering::SeqCst) {
            if let Some(tools) = &tools {
                tools.close();
            }
            return;
        }
        let base = private_folder(NativeClientId::Claude);
        let cwd = base.join("work");
        let _ = std::fs::create_dir_all(&cwd);
        let files = base.join(format!("run-{}", random_uuid()));
        if std::fs::create_dir_all(&files).is_err() {
            if let Some(tools) = &tools {
                tools.close();
            }
            self.fail(native_error(
                NativeClientId::Claude,
                NativeFailure::Failed,
                "Claude Code could not be prepared.",
            ));
            return;
        }
        if let Ok(mut guard) = self.files.lock() {
            *guard = Some(files.clone());
        }
        let map_name = |name: &str| client_tool_name(name);
        let translator: Option<&dyn Fn(&str) -> String> =
            tools.as_ref().map(|_| &map_name as &dyn Fn(&str) -> String);
        let turns = claude_turns(&request.messages, translator);
        let (past, now) = split_turns(&turns);
        let mut args: Vec<String> = vec![
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--no-session-persistence",
            "--setting-sources",
            "",
            "--disable-slash-commands",
            "--strict-mcp-config",
            "--tools",
            "",
            "--model",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        args.push(request.model.clone());
        let system = if request.system.trim().is_empty() {
            "Answer the user.".to_owned()
        } else {
            request.system.clone()
        };
        let system_file = files.join("system.txt");
        if write_private(&system_file, &system).is_err() {
            self.fail(native_error(
                NativeClientId::Claude,
                NativeFailure::Failed,
                "Claude Code could not be prepared.",
            ));
            self.remove_files();
            return;
        }
        args.push("--system-prompt-file".to_owned());
        args.push(system_file.to_string_lossy().into_owned());
        if !past.is_empty() {
            let transcript = files.join("history.jsonl");
            let body = transcript_of(
                &past,
                &random_uuid(),
                &cwd.to_string_lossy(),
                &request.model,
                "2.1.358",
            );
            if write_private(&transcript, &body).is_err() {
                self.fail(native_error(
                    NativeClientId::Claude,
                    NativeFailure::Failed,
                    "Claude Code could not be prepared.",
                ));
                self.remove_files();
                return;
            }
            args.push("--resume".to_owned());
            args.push(transcript.to_string_lossy().into_owned());
        }
        if let Some(tools) = &tools {
            args.push("--mcp-config".to_owned());
            args.push(tools.config(TOKEN_VARIABLE));
            args.push("--allowedTools".to_owned());
            args.push("mcp__kou".to_owned());
        }
        let reasoning = request
            .reasoning
            .as_deref()
            .filter(|value| *value != "provider-default");
        if let Some(effort) = reasoning {
            args.push("--effort".to_owned());
            args.push(
                if LEVELS.contains(&effort) {
                    effort
                } else {
                    "low"
                }
                .to_owned(),
            );
        }
        let mut extra = BTreeMap::new();
        if let Some(tools) = &tools {
            extra.insert(TOKEN_VARIABLE.to_owned(), tools.token.clone());
        }
        if reasoning == Some("none") {
            extra.insert("MAX_THINKING_TOKENS".to_owned(), "0".to_owned());
        }
        let env = client_env(&options, extra);
        let spawned = start_program(
            &program_path,
            &args,
            &ProgramOptions {
                env,
                cwd: cwd.clone(),
            },
        );
        let spawned = match spawned {
            Ok(spawned) => spawned,
            Err(_) => {
                self.fail(native_error(
                    NativeClientId::Claude,
                    NativeFailure::Failed,
                    "Claude Code could not be started.",
                ));
                self.remove_files();
                return;
            }
        };
        let program = Arc::new(spawned.program);
        if let Ok(mut guard) = self.program.lock() {
            *guard = Some(program.clone());
        }
        if self.closed.load(Ordering::SeqCst) {
            program.stop();
            return;
        }
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<String>();
        let mut stdin = spawned.stdin;
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            while let Some(text) = receiver.recv().await {
                if stdin.write_all(text.as_bytes()).await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });
        if let Ok(mut guard) = self.writer.lock() {
            *guard = Some(sender.clone());
        }
        let user_message = json!({
            "type": "user",
            "message": { "role": "user", "content": now }
        });
        let _ = sender.send(format!("{user_message}\n"));
        super::process::drain_stream(spawned.stderr);
        let stream = self.stream.clone();
        tokio::spawn(async move {
            super::process::read_lines(
                spawned.stdout,
                Arc::new(move |line| stream.write(&format!("{line}\n"))),
            )
            .await;
        });
        let session_stream = self.stream.clone();
        let session_files = self.files.clone();
        let closed = self.closed.load(Ordering::SeqCst);
        let _ = closed;
        watch_exit(
            &program,
            Arc::new(move |_code| {
                session_stream.fail(native_error(
                    NativeClientId::Claude,
                    NativeFailure::Failed,
                    "Claude Code ended before finishing its answer.",
                ));
                if let Some(path) = session_files.lock().ok().and_then(|mut guard| guard.take()) {
                    tokio::spawn(async move {
                        for _ in 0..10 {
                            if std::fs::remove_dir_all(&path).is_ok() || !path.exists() {
                                return;
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        }
                    });
                }
            }),
        );
    }
}

fn write_private(path: &Path, content: &str) -> std::io::Result<()> {
    std::fs::write(path, content)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

impl NativeSession for Session {
    fn read(&self) -> BoxStream<'_, Result<NativeEvent, StreamError>> {
        self.stream.read()
    }

    fn answer(&self, results: Vec<NativeToolResult>) {
        if let Some(tools) = self.tools.lock().ok().and_then(|guard| guard.clone()) {
            tools.answer(results);
        }
    }

    fn close(&self) {
        Session::close(self);
    }
}

mod access;
mod start;
pub use access::{ClaudeClient, claude_client};
pub(crate) use start::start;
