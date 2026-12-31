use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use super::super::antigravity_history::{Step, write_earlier};
use super::super::antigravity_home::{AGENT, AntigravityHome, create_home};
use super::super::client::{NativeClientId, NativeFailure, native_error};
use super::super::process::{ProgramOptions, start_program, watch_exit};
use super::super::rpc::{ProgramRpc, RpcMessage, RpcOptions};
use super::super::tool_server::ToolServer;
use super::model::environment;
use crate::llm::stream::StreamError;
pub struct Opened {
    pub session_id: String,
    pub models: Vec<String>,
    /// The account has a plan.
    pub plan: bool,
}

/// One running client with its private configuration.
pub struct AntigravityProgram {
    pub rpc: Arc<ProgramRpc>,
    pub home: PathBuf,
    pub work: PathBuf,
}

impl AntigravityProgram {
    pub fn new(
        program: &Path,
        system: &str,
        server: Option<&ToolServer>,
        names: &[String],
        on_message: Arc<dyn Fn(RpcMessage) + Send + Sync>,
        on_end: Arc<dyn Fn(StreamError) + Send + Sync>,
    ) -> Self {
        let folder: AntigravityHome = create_home(system, server, names);
        let args: Vec<String> = vec![
            "acp".to_owned(),
            "--gemini-dir".to_owned(),
            folder.home.to_string_lossy().into_owned(),
            "--agent".to_owned(),
            AGENT.to_owned(),
            "--process-per-session".to_owned(),
            "--disable-telemetry".to_owned(),
            "--include-default-customizations=false".to_owned(),
        ];
        let spawned = start_program(
            program,
            &args,
            &ProgramOptions {
                env: environment(),
                cwd: folder.work.clone(),
            },
        );
        let run_path = folder.run_path();
        if let Ok(spawned) = &spawned {
            watch_exit(
                &spawned.program,
                Arc::new(move |_| remove_folder(run_path.clone())),
            );
        } else {
            remove_folder(run_path);
        }
        let rpc = ProgramRpc::new(
            spawned,
            RpcOptions {
                client: NativeClientId::Antigravity,
                label: "Antigravity".to_owned(),
                envelope: Some(json!({ "jsonrpc": "2.0" })),
                codes: BTreeMap::from([(-32000, NativeFailure::SignedOut)]),
                failure_of: None,
                on_message,
                on_end,
            },
        );
        AntigravityProgram {
            rpc,
            home: folder.home,
            work: folder.work,
        }
    }

    pub async fn open(&self) -> Result<Opened, StreamError> {
        self.rpc
            .call(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": { "name": "kou", "title": "Kou", "version": "1" }
                }),
            )
            .await?;
        self.new_conversation().await
    }

    pub async fn new_conversation(&self) -> Result<Opened, StreamError> {
        let result = self
            .rpc
            .call("session/new", json!({ "cwd": self.work, "mcpServers": [] }))
            .await?;
        let session_id = result
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let models = result
            .get("models")
            .and_then(|models| models.get("availableModels"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.get("modelId").and_then(Value::as_str))
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let plan = result
            .get("_meta")
            .and_then(|meta| meta.get("antigravity"))
            .and_then(|meta| meta.get("tier"))
            .is_some();
        Ok(Opened {
            session_id,
            models,
            plan,
        })
    }

    /// Puts the earlier turns in a conversation just opened and opens it again with them.
    pub async fn recall(&self, session_id: &str, steps: &[Step]) -> Result<(), StreamError> {
        self.rpc
            .call("session/close", json!({ "sessionId": session_id }))
            .await?;
        let database = self
            .home
            .join("antigravity-cli")
            .join("conversations")
            .join(format!("{session_id}.db"));
        write_earlier(&database, session_id, steps)
            .await
            .map_err(|error| {
                native_error(NativeClientId::Antigravity, NativeFailure::Failed, error)
            })?;
        self.rpc
            .call(
                "session/load",
                json!({ "sessionId": session_id, "cwd": self.work, "mcpServers": [] }),
            )
            .await?;
        Ok(())
    }
}

fn remove_folder(path: PathBuf) {
    tokio::spawn(async move {
        for _ in 0..10 {
            if std::fs::remove_dir_all(&path).is_ok() || !path.exists() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    });
}
