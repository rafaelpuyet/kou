// Full runtime composition: complete tool registry, composed turn engine, MCP connections,
// routine scheduler/notification delivery, live settings and the administrative CLI smoke.
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use kou::app::{ComposeOptions, bootstrap_app_with, compose_with_transport};
use kou::config::Config;
use kou::gateway::devices::{DeviceStore, StoreTokens};
use kou::gateway::event_store::EventStore;
use kou::gateway::router::GatewayState;
use kou::gateway::turn::TurnRequest;
use kou::gateway::{CallRegistry, DefaultCallPipeline, TicketStore};
use kou::llm::stream::{Transport, TransportResponse};
use kou::mcp::{McpError, McpServerConfig, Transport as McpTransport, TransportFactory};
use kou::session::{LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole};
use kou_protocol::{PushEvent, TurnState};
use serde_json::{Value, json};
use tempfile::TempDir;

#[derive(Clone)]
struct Scripted {
    answers: Arc<Mutex<VecDeque<(u16, String)>>>,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl Scripted {
    fn new(answers: Vec<(u16, String)>) -> Self {
        Scripted {
            answers: Arc::new(Mutex::new(answers.into())),
            requests: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl Transport for Scripted {
    async fn post(
        &self,
        _url: &str,
        _headers: BTreeMap<String, String>,
        body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        self.requests
            .lock()
            .unwrap()
            .push(serde_json::from_slice(&body).unwrap());
        let (status, body) = self
            .answers
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or((200, sse_text("ok")));
        Ok(TransportResponse { status, body })
    }
}

fn sse_text(text: &str) -> String {
    format!(
        "data: {{\"choices\":[{{\"delta\":{{\"content\":{}}}}}]}}\n\ndata: [DONE]\n\n",
        serde_json::to_string(text).unwrap()
    )
}

fn sse_tool_call(id: &str, name: &str, arguments: &str) -> String {
    format!(
        "data: {{\"choices\":[{{\"delta\":{{\"tool_calls\":[{{\"index\":0,\"id\":{},\"function\":{{\"name\":{},\"arguments\":{}}}}}]}},\"finish_reason\":\"tool_calls\"}}]}}\n\ndata: [DONE]\n\n",
        serde_json::to_string(id).unwrap(),
        serde_json::to_string(name).unwrap(),
        serde_json::to_string(arguments).unwrap(),
    )
}

fn configured() -> Config {
    let mut config = Config::default();
    let profile = config.model_profiles.get_mut("default").unwrap();
    profile.primary.provider = "openai".to_owned();
    profile.primary.model = "gpt-5".to_owned();
    profile.fallback = None;
    config
}

fn test_env() -> kou::app::EnvLookup {
    Arc::new(|name| (name == "OPENAI_API_KEY").then(|| "sk-test".to_owned()))
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

fn workspace(dir: &TempDir) -> (std::path::PathBuf, Config) {
    let cwd = dir.path().join("project");
    fs::create_dir_all(&cwd).unwrap();
    (cwd, configured())
}

fn base(cwd: &std::path::Path, config: Config) -> Arc<kou::app::AppBase> {
    Arc::new(bootstrap_app_with(cwd, config, &BTreeMap::new()).unwrap())
}

#[allow(dead_code)]
fn gateway_state(
    data_dir: &std::path::Path,
    events: Arc<EventStore>,
    sessions: Arc<SessionStore>,
) -> Arc<GatewayState> {
    let devices = Arc::new(DeviceStore::in_memory().unwrap());
    Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-test".to_owned(),
        instance_name: None,
        devices: Arc::new(StoreTokens(devices)),
        tickets: TicketStore::default(),
        host_admin_token: None,
        pairing: None,
        device_admin: None,
        events: Some(events),
        sessions: Some(sessions),
        model_profiles: vec!["default".to_owned()],
        turn_runner: None,
        data_dir: Some(data_dir.to_path_buf()),
        cwd: Some(data_dir.to_path_buf()),
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

#[test]
fn composition_registers_every_runtime_tool() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let composed = runtime()
        .block_on(compose_with_transport(
            base,
            Scripted::new(Vec::new()),
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
        ))
        .unwrap();
    let names = composed.registry.names();
    for expected in [
        "read",
        "write",
        "edit",
        "search_files",
        "bash",
        "memory",
        "todo",
        "vault",
        "record",
        "manual",
        "manual_list",
        "manual_search",
        "manual_read",
        "manual_write",
        "manual_move",
        "manual_delete",
        "sessions",
        "search_history",
        "clarify",
        "widget",
        "codemode",
        "delegate_task",
        "process_manage",
        "computer",
        "browser",
        "routine",
        "speak",
        "transcribe",
        "mcp",
    ] {
        assert!(
            names.iter().any(|name| name == expected),
            "missing {expected} in {names:?}"
        );
    }
    assert_eq!(composed.engine.registry.names(), names);
    assert!(composed.skills_dirs.iter().any(|path| path.exists()));
}

#[test]
fn composed_engine_runs_a_tool_turn_with_the_complete_registry() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let note = cwd.join("note.txt");
    fs::write(&note, "the secret word is pineapple").unwrap();
    let args = json!({"path": note.display().to_string()}).to_string();
    let send = serde_json::json!({
        "kind": "message",
        "text": "The file says pineapple."
    })
    .to_string();
    let second = format!(
        "data: {{\"choices\":[{{\"delta\":{{\"content\":\"The file says pineapple.\",\"tool_calls\":[{{\"index\":0,\"id\":\"call_2\",\"function\":{{\"name\":\"send_message\",\"arguments\":{}}}}}]}},\"finish_reason\":\"tool_calls\"}}]}}\n\ndata: [DONE]\n\n",
        serde_json::to_string(&send).unwrap()
    );
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_1", "read", &args)),
        (200, second),
    ]);
    let requests = transport.requests.clone();
    let base = base(&cwd, config);
    let rt = runtime();
    let composed = rt
        .block_on(compose_with_transport(
            base,
            transport,
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
        ))
        .unwrap();
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions
        .append_messages(
            LEGACY_SESSION_ID,
            &[TranscriptMessage::new(
                TranscriptRole::User,
                "read the file",
            )],
        )
        .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let turn = TurnRequest {
        session_id: LEGACY_SESSION_ID.to_owned(),
        text: "read the file".to_owned(),
        user_message_id: 1,
        reply_to: None,
        todo: None,
        retry: false,
        name: None,
        resume: None,
        voice: None,
        events: events.clone(),
        sessions: sessions.clone(),
    };
    let report = rt
        .block_on(
            composed
                .engine
                .run_turn(turn, kou::app::turn::TurnCancellation::new(), None),
        )
        .unwrap();
    assert_eq!(report.text, "The file says pineapple.");
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let tools = requests[0]["tools"].as_array().unwrap();
    for expected in ["browser", "routine", "process_manage", "codemode"] {
        assert!(
            tools
                .iter()
                .any(|tool| tool["function"]["name"] == expected),
            "tool {expected} was not declared"
        );
    }
    let system = requests[0]["messages"][0]["content"].as_str().unwrap();
    assert!(system.contains("Timezone:"));
    assert!(system.contains("read"));
    assert_eq!(requests[1]["messages"][3]["role"], "tool");
    assert!(
        requests[1]["messages"][3]["content"]
            .as_str()
            .unwrap()
            .contains("pineapple")
    );
    let transcript = sessions.load_transcript(LEGACY_SESSION_ID).unwrap();
    assert!(
        transcript
            .iter()
            .any(|row| row.content.contains("The file says pineapple.")),
        "the answer stays in the transcript"
    );
    let states: Vec<TurnState> = events
        .since(0, 20)
        .unwrap()
        .iter()
        .filter_map(|event| match event {
            PushEvent::TurnStatus(status) => Some(status.state),
            _ => None,
        })
        .collect();
    assert_eq!(states.first(), Some(&TurnState::Started));
    assert_eq!(states.last(), Some(&TurnState::Done));
}

struct FakeMcpTransport {
    incoming: VecDeque<Value>,
}

impl McpTransport for FakeMcpTransport {
    fn send<'a>(&'a mut self, message: Value) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async move {
            let Some(id) = message.get("id").cloned() else {
                return Ok(());
            };
            let result = match message.get("method").and_then(Value::as_str).unwrap_or("") {
                "initialize" => json!({
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "serverInfo": {"name": "fake", "version": "1"}
                }),
                "tools/list" => json!({"tools": [{
                    "name": "ping",
                    "description": "Ping the fake server",
                    "inputSchema": {"type": "object", "properties": {}},
                    "annotations": {"readOnlyHint": true}
                }]}),
                "tools/call" => json!({"content": [{"type": "text", "text": "pong"}]}),
                _ => json!({}),
            };
            self.incoming
                .push_back(json!({"jsonrpc": "2.0", "id": id, "result": result}));
            Ok(())
        })
    }

    fn recv<'a>(&'a mut self) -> BoxFuture<'a, Result<Value, McpError>> {
        Box::pin(async move {
            self.incoming
                .pop_front()
                .ok_or_else(|| McpError::Transport("no reply".to_owned()))
        })
    }

    fn close<'a>(&'a mut self) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async { Ok(()) })
    }
}

#[test]
fn composition_connects_configured_mcp_servers_and_registers_their_tools() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    fs::write(
        data_dir.join("mcp.json"),
        json!({"mcpServers": {"fake": {"command": "unused"}}}).to_string(),
    )
    .unwrap();
    let factory: TransportFactory = Arc::new(|_config: &McpServerConfig| {
        Ok(Box::new(FakeMcpTransport {
            incoming: VecDeque::new(),
        }) as Box<dyn McpTransport>)
    });
    let rt = runtime();
    let composed = rt
        .block_on(compose_with_transport(
            base,
            Scripted::new(Vec::new()),
            ComposeOptions {
                env: Some(test_env()),
                mcp_factory: Some(factory),
            },
        ))
        .unwrap();
    let names = composed.registry.names();
    assert!(names.iter().any(|name| name == "mcp"));
    assert!(
        names.iter().any(|name| name == "mcp__fake__ping"),
        "missing discovered tool in {names:?}"
    );
    let output = rt
        .block_on(
            composed
                .registry
                .run(&composed.base.policy, None, "mcp__fake__ping", json!({})),
        )
        .unwrap();
    assert_eq!(output.content, "pong");
    let inventory = rt.block_on(async { composed.mcp.read().await.inventory() });
    assert_eq!(inventory.len(), 1);
    assert_eq!(inventory[0].name, "fake");
    assert_eq!(inventory[0].tools, vec!["ping"]);
    composed.stop_mcp_reload();
    rt.block_on(composed.close_mcp());
}
