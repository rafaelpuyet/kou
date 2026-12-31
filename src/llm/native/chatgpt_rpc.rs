//! Starts ChatGPT's client with nothing of the person's own configuration for coding.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use super::client::{NativeClientId, NativeFailure, native_error, random_uuid};
use super::process::{ProgramOptions, child_env_with, start_program, watch_exit};
use super::rpc::{ProgramRpc, RpcOptions};
use crate::llm::stream::StreamError;

pub const CLIENT: NativeClientId = NativeClientId::Chatgpt;

pub fn failure(kind: NativeFailure, message: impl Into<String>) -> StreamError {
    native_error(CLIENT, kind, message)
}

/// What the person has in their own configuration for coding stays out of these runs.
const OVERRIDES: [(&str, &str); 20] = [
    ("web_search", "\"disabled\""),
    ("history.persistence", "\"none\""),
    ("notify", "[]"),
    ("mcp_servers", "{}"),
    ("project_doc_max_bytes", "0"),
    ("model_auto_compact_token_limit", "9000000000"),
    ("features.apps", "false"),
    ("features.browser_use", "false"),
    ("features.computer_use", "false"),
    ("features.goals", "false"),
    ("features.hooks", "false"),
    ("features.image_generation", "false"),
    ("features.multi_agent", "false"),
    ("features.plugins", "false"),
    ("features.shell_snapshot", "false"),
    ("features.shell_tool", "false"),
    ("features.sleep_tool", "false"),
    ("features.tool_suggest", "false"),
    ("features.unbounded_connection_retries", "false"),
    ("features.view_image", "false"),
];

fn environment(home: Option<&Path>) -> BTreeMap<String, String> {
    let mut extra = BTreeMap::new();
    for name in [
        "CODEX_HOME",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "SSL_CERT_FILE",
    ] {
        if let Some(value) = std::env::var(name).ok().filter(|value| !value.is_empty()) {
            extra.insert(name.to_owned(), value);
        }
    }
    if let Some(home) = home {
        extra.insert("CODEX_HOME".to_owned(), home.to_string_lossy().into_owned());
    }
    child_env(&extra)
}

fn child_env(extra: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    child_env_with(&[], extra.clone())
}

pub struct ChatgptRpc {
    rpc: Arc<ProgramRpc>,
}

impl ChatgptRpc {
    pub fn new(
        program: &Path,
        home: Option<&Path>,
        overrides: &BTreeMap<String, String>,
        on_message: Arc<dyn Fn(super::rpc::RpcMessage) + Send + Sync>,
        on_end: Arc<dyn Fn(StreamError) + Send + Sync>,
    ) -> Arc<Self> {
        let mut settings: Vec<(String, String)> = OVERRIDES
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        for (name, value) in overrides {
            if let Some(existing) = settings.iter_mut().find(|(key, _)| key == name) {
                existing.1 = value.clone();
            } else {
                settings.push((name.clone(), value.clone()));
            }
        }
        let mut args: Vec<String> = vec!["app-server".to_owned()];
        for (name, value) in settings {
            args.push("-c".to_owned());
            args.push(format!("{name}={value}"));
        }
        let cwd = std::env::temp_dir().join(format!("kou-client-{}", random_uuid()));
        let _ = std::fs::create_dir_all(&cwd);
        let env = environment(home);
        let spawned = start_program(
            program,
            &args,
            &ProgramOptions {
                env,
                cwd: cwd.clone(),
            },
        );
        if let Ok(spawned) = &spawned {
            let cleanup = cwd.clone();
            watch_exit(
                &spawned.program,
                Arc::new(move |_| {
                    let cleanup = cleanup.clone();
                    tokio::spawn(async move {
                        for _ in 0..5 {
                            if std::fs::remove_dir_all(&cleanup).is_ok() || !cleanup.exists() {
                                return;
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                        }
                    });
                }),
            );
        }
        let rpc = ProgramRpc::new(
            spawned,
            RpcOptions {
                client: CLIENT,
                label: "ChatGPT's client".to_owned(),
                envelope: None,
                codes: BTreeMap::new(),
                failure_of: None,
                on_message,
                on_end,
            },
        );
        Arc::new(ChatgptRpc { rpc })
    }

    /// Returns the version the client reports.
    pub async fn open(&self) -> Result<String, StreamError> {
        let result = self
            .rpc
            .call(
                "initialize",
                json!({
                    "clientInfo": { "name": "kou", "title": "Kou", "version": "1" },
                    "capabilities": { "experimentalApi": true, "requestAttestation": false }
                }),
            )
            .await?;
        self.rpc.send(json!({ "method": "initialized" }));
        let user_agent = result
            .get("userAgent")
            .and_then(Value::as_str)
            .unwrap_or("");
        let pattern = regex::Regex::new(r"/(\d+\.\d+\.\d+)").expect("version regex");
        Ok(pattern
            .captures(user_agent)
            .and_then(|captures| captures.get(1))
            .map(|found| found.as_str().to_owned())
            .unwrap_or_default())
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, StreamError> {
        self.rpc.call(method, params).await
    }

    pub fn send(&self, message: Value) {
        self.rpc.send(message);
    }

    pub fn close(&self) {
        self.rpc.close();
    }
}

#[allow(dead_code)]
fn _path(_: PathBuf) {}
