// End-to-end wiring of the composed runtime: skill/vault tools, live MCP manager, routine
// canonical helpers and notification collectors, and subagent delivery to the parent chat.
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;
use kou::app::compose::compose_with_transport_browser;
use kou::app::{ComposeOptions, bootstrap_app_with, compose_with_transport};
use kou::config::Config;
use kou::gateway::{
    CallRegistry, DefaultCallPipeline, TicketStore,
    devices::{DeviceStore, StoreTokens},
    event_store::EventStore,
    mcp_live,
    push::approvals::{ApprovalOutcome, finish},
    router::GatewayState,
    turn::TurnRequest,
};
use kou::llm::stream::{Transport, TransportResponse};
use kou::mcp::{McpError, McpServerConfig, Transport as McpTransport, TransportFactory};
use kou::routine::{
    CollectorDeps, NOTIFICATION_MESSAGE_NAME, NotificationBatch, NotificationBatchEvent,
    NotificationCollector, NotificationInboxJob, NotificationMarker, RoutineJobDef,
    RoutineNotifications, RoutinePhase, RoutineReport, Schedule, create_routine_job,
    default_dreaming_record, get_notification_cursor, ingest_notification_batch,
    list_dispatched_notification_cases, mark_notification_dispatched,
    notification_inbox::list_notification_cases_at, notification_session,
};
use kou::session::{
    SessionStore, TurnCheckpoint, TurnCheckpointStore, TurnOwner, create_turn_checkpoint_store,
};
use kou::storage::open_db;
use kou::subagents::sessions::{create_session, get_session, open_store};
use kou::subagents::{
    PendingSubagentResult, SubagentOutcome, SubagentRun, list_pending_subagent_results,
    list_subagent_runs, record_pending_subagent_result, save_subagent_run, subagent_result_message,
};
use kou::tools::browser::{
    AbortController, BrowserSession, ConnectFn, HandoffOutcome,
    backend::{
        ActTarget, BrowserDriver, DialogSeen, DialogSpec, DriverResult, NavResult, PageDriver,
        ScreenshotRequest,
    },
};
use kou::tools::{Policy, PolicyOptions};
use kou::vault::{
    NewCredential, RawField, add_credential, create_pin_with_params, crypto::ScryptParams,
};
use kou_protocol::PushEvent;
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
#[derive(Clone)]
struct PendingTransport;
impl Transport for PendingTransport {
    async fn post(
        &self,
        _url: &str,
        _headers: BTreeMap<String, String>,
        _body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        std::future::pending().await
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

struct FakePage(Mutex<Vec<String>>, Mutex<Vec<Option<String>>>);
impl FakePage {
    fn new() -> Arc<Self> {
        Arc::new(FakePage(Mutex::new(Vec::new()), Mutex::new(Vec::new())))
    }
}

impl PageDriver for FakePage {
    fn url(&self) -> BoxFuture<'_, String> {
        Box::pin(async { "https://shop.example.com/login".to_owned() })
    }
    fn title(&self) -> BoxFuture<'_, String> {
        Box::pin(async { "Shop".to_owned() })
    }
    fn goto<'a>(&'a self, _url: &'a str, _ms: u64) -> BoxFuture<'a, DriverResult<NavResult>> {
        Box::pin(async { Ok(NavResult::default()) })
    }
    fn close(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
    fn is_closed(&self) -> bool {
        false
    }
    fn set_default_timeout(&self, _ms: u64) {}
    fn wait_for_load_state<'a>(&'a self, _s: &'a str, _ms: u64) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }
    fn frame_urls(&self) -> BoxFuture<'_, Vec<String>> {
        Box::pin(async { vec!["https://shop.example.com/login".to_owned()] })
    }
    fn evaluate_owned(
        &self,
        _frame: usize,
        expression: String,
    ) -> BoxFuture<'_, DriverResult<Value>> {
        Box::pin(async move {
            if expression.contains("collectRawFields") {
                let fields = [
                    RawField {
                        selector: "#email".into(),
                        name: "email".into(),
                        input_type: "email".into(),
                        ..RawField::default()
                    },
                    RawField {
                        selector: "#password".into(),
                        name: "password".into(),
                        input_type: "password".into(),
                        ..RawField::default()
                    },
                ];
                return Ok(serde_json::to_value(fields).unwrap());
            }
            Ok(Value::String(String::new()))
        })
    }
    fn go_back(&self) -> BoxFuture<'_, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }
    fn click<'a>(
        &'a self,
        _t: &'a ActTarget,
        _d: Option<DialogSpec>,
    ) -> BoxFuture<'a, DriverResult<Option<DialogSeen>>> {
        Box::pin(async { Ok(None) })
    }
    fn fill<'a>(
        &'a self,
        target: &'a ActTarget,
        value: &'a str,
    ) -> BoxFuture<'a, DriverResult<String>> {
        Box::pin(async move {
            self.0.lock().unwrap().push(value.to_owned());
            self.1.lock().unwrap().push(target.selector.clone());
            Ok(value.to_owned())
        })
    }
    fn select<'a>(&'a self, _t: &'a ActTarget, _v: &'a str) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }
    fn upload<'a>(&'a self, _t: &'a ActTarget, _p: &'a str) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }
    fn hover<'a>(&'a self, _t: &'a ActTarget) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }
    fn scroll<'a>(
        &'a self,
        _t: Option<&'a ActTarget>,
        _a: i64,
    ) -> BoxFuture<'a, DriverResult<Option<String>>> {
        Box::pin(async { Ok(None) })
    }
    fn wheel(&self, _x: f64, _y: f64, _d: i64) -> BoxFuture<'_, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }
    fn press<'a>(&'a self, _k: &'a str) -> BoxFuture<'a, DriverResult<()>> {
        Box::pin(async { Ok(()) })
    }
    fn screenshot<'a>(&'a self, _r: &'a ScreenshotRequest) -> BoxFuture<'a, DriverResult<Vec<u8>>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

struct FakeBrowser(Arc<FakePage>);

impl BrowserDriver for FakeBrowser {
    fn new_page(&self) -> BoxFuture<'_, DriverResult<Arc<dyn PageDriver>>> {
        let page: Arc<dyn PageDriver> = self.0.clone();
        Box::pin(async move { Ok(page) })
    }
    fn pages(&self) -> BoxFuture<'_, Vec<Arc<dyn PageDriver>>> {
        let page: Arc<dyn PageDriver> = self.0.clone();
        Box::pin(async move { vec![page] })
    }
    fn is_connected(&self) -> bool {
        true
    }
    fn close(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

fn fake_browser_session(page: Arc<FakePage>) -> Arc<BrowserSession> {
    let connect: ConnectFn = Arc::new(move || {
        let browser = Arc::new(FakeBrowser(page.clone()));
        Box::pin(async move { Ok(browser as Arc<dyn BrowserDriver>) })
    });
    Arc::new(BrowserSession::with_connect(connect))
}

fn configured() -> Config {
    let mut config = Config::default();
    let profile = config.model_profiles.get_mut("default").unwrap();
    profile.primary.provider = "openai".to_owned();
    profile.primary.model = "gpt-5".to_owned();
    profile.fallback = None;
    config
}

struct FakeMcp(VecDeque<Value>);

impl McpTransport for FakeMcp {
    fn send<'a>(&'a mut self, message: Value) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async move {
            let Some(id) = message.get("id").cloned() else {
                return Ok(());
            };
            let result = match message.get("method").and_then(Value::as_str).unwrap_or("") {
                "initialize" => {
                    json!({"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"fake","version":"1"}})
                }
                "tools/list" => {
                    json!({"tools":[{"name":"ping","description":"Ping","inputSchema":{"type":"object","properties":{}},"annotations":{"readOnlyHint":true}},{"name":"send-note","description":"Sends a note","inputSchema":{"type":"object","properties":{"text":{"type":"string"}}}}]})
                }
                "tools/call" => {
                    json!({"content":[{"type":"text","text":message["params"].to_string()}]})
                }
                _ => json!({}),
            };
            self.0
                .push_back(json!({"jsonrpc":"2.0","id":id,"result":result}));
            Ok(())
        })
    }
    fn recv<'a>(&'a mut self) -> BoxFuture<'a, Result<Value, McpError>> {
        Box::pin(async move {
            self.0
                .pop_front()
                .ok_or_else(|| McpError::Transport("no reply".into()))
        })
    }
    fn close<'a>(&'a mut self) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async { Ok(()) })
    }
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
fn base(cwd: &Path, config: Config) -> Arc<kou::app::AppBase> {
    Arc::new(bootstrap_app_with(cwd, config, &BTreeMap::new()).unwrap())
}
fn workspace(dir: &TempDir) -> (PathBuf, Config) {
    let cwd = dir.path().join("project");
    fs::create_dir_all(&cwd).unwrap();
    (cwd, configured())
}

/// Keeps the turns the chat was asked to run.
#[derive(Default)]
struct RecordedTurns(std::sync::Mutex<Vec<(String, String)>>);

impl kou::gateway::TurnRunner for RecordedTurns {
    fn run<'a>(
        &'a self,
        turn: kou::gateway::TurnRequest,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        self.0.lock().unwrap().push((turn.session_id, turn.text));
        Box::pin(async {})
    }
}

fn gateway_state(
    data_dir: &Path,
    events: Arc<EventStore>,
    sessions: Arc<SessionStore>,
    turn_runner: Option<Arc<dyn kou::gateway::TurnRunner>>,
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
        turn_runner,
        data_dir: Some(data_dir.to_path_buf()),
        cwd: Some(data_dir.to_path_buf()),
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

struct CaptureRunner(Arc<Mutex<Vec<(String, String)>>>);

impl kou::gateway::TurnRunner for CaptureRunner {
    fn run<'a>(&'a self, turn: TurnRequest) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        self.0.lock().unwrap().push((turn.session_id, turn.text));
        Box::pin(async {})
    }
}

#[test]
fn composition_wires_skill_vault_browser_and_live_mcp_manager() {
    const SCRYPT: ScryptParams = ScryptParams {
        n: 1_024,
        r: 8,
        p: 1,
    };
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    create_pin_with_params(&data_dir, "123456", &SCRYPT).unwrap();
    let credential = add_credential(
        &data_dir,
        NewCredential::Login {
            title: "Shop".into(),
            identifier: "person@example.com".into(),
            domain: "example.com".into(),
            password: "s3cret-pass".into(),
        },
    )
    .unwrap()
    .id;
    fs::write(
        data_dir.join("mcp.json"),
        json!({"mcpServers":{"fake":{"command":"unused"}}}).to_string(),
    )
    .unwrap();
    let factory: TransportFactory = Arc::new(|_: &McpServerConfig| {
        Ok(Box::new(FakeMcp(VecDeque::new())) as Box<dyn McpTransport>)
    });
    let page = FakePage::new();
    let session = fake_browser_session(page.clone());
    let rt = runtime();
    let composed = rt
        .block_on(compose_with_transport_browser(
            base,
            Scripted::new(Vec::new()),
            ComposeOptions {
                env: Some(test_env()),
                mcp_factory: Some(factory),
            },
            Some(session.clone()),
        ))
        .unwrap();
    let names = composed.registry.names();
    assert!(names.iter().any(|name| name == "skill"), "{names:?}");
    assert!(names.iter().any(|name| name == "vault"), "{names:?}");
    let listed = rt
        .block_on(
            composed
                .registry
                .get("skill")
                .unwrap()
                .run(json!({"action": "list"})),
        )
        .unwrap();
    let listed: Value = serde_json::from_str(&listed.content).unwrap();
    assert!(listed["skills"].is_array());
    let inventory = rt.block_on(mcp_live::inventory(&data_dir));
    assert_eq!(inventory.len(), 1);
    assert_eq!(inventory[0].name, "fake");
    let events = Arc::new(EventStore::in_memory().unwrap());
    let state = gateway_state(
        &data_dir,
        events.clone(),
        Arc::new(SessionStore::in_memory().unwrap()),
        None,
    );
    composed.binding.bind(&state, None);
    rt.block_on(session.open(
        "https://shop.example.com/login",
        false,
        kou::tools::browser::MAIN_RUN,
    ))
    .unwrap();
    let vault = composed.registry.get("vault").unwrap();
    let out = rt.block_on(async {
        tokio::join!(
            vault.run(json!({"action": "fill", "credentialId": credential})),
            async {
                let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                loop {
                    if let Some(PushEvent::Approval(approval)) = events
                        .since(0, 50)
                        .unwrap()
                        .into_iter()
                        .find(|e| matches!(e, PushEvent::Approval(_)))
                    {
                        finish(
                            &state,
                            &state.push_runtime(),
                            &events,
                            &approval.request_id,
                            ApprovalOutcome::Once,
                            false,
                            None,
                        );
                        return;
                    }
                    assert!(
                        tokio::time::Instant::now() < deadline,
                        "approval was not requested"
                    );
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        )
    });
    let output = out.0.unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["status"], json!("filled"));
    assert_eq!(value["filled"], json!(["identifier", "password"]));
    assert!(!output.content.contains("s3cret-pass"));
    assert_eq!(
        page.0.lock().unwrap().as_slice(),
        ["person@example.com", "s3cret-pass"]
    );
    composed.stop_mcp_reload();
    rt.block_on(composed.close_mcp());
    mcp_live::forget_mcp_manager(&data_dir);
}

#[test]
fn a_script_asks_the_person_before_an_external_tool_its_connector_guards() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let (data_dir, policy) = (base.data_dir.clone(), base.policy.clone());
    let manifest = |access: Value| {
        let servers = json!({"mcpServers":{"my-notes":{"command":"unused","kouAccess":access}}});
        fs::write(data_dir.join("mcp.json"), servers.to_string()).unwrap();
    };
    manifest(json!({"tools": {"send-note": "ask"}}));
    let factory: TransportFactory = Arc::new(|_: &McpServerConfig| {
        Ok(Box::new(FakeMcp(VecDeque::new())) as Box<dyn McpTransport>)
    });
    let rt = runtime();
    let composed = rt
        .block_on(compose_with_transport_browser(
            base,
            Scripted::new(Vec::new()),
            ComposeOptions {
                env: Some(test_env()),
                mcp_factory: Some(factory),
            },
            Some(fake_browser_session(FakePage::new())),
        ))
        .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let state = gateway_state(&data_dir, events.clone(), sessions, None);
    composed.binding.bind(&state, None);
    let approver = composed.binding.approver();
    let script = json!({
        "action": "run",
        "code": "const sent = await tools.my_notes.send_note({ text: 'hola' }); return sent.content[0].text;",
    });
    let run = || {
        composed
            .registry
            .run(&policy, None, "codemode", script.clone())
    };
    let scope = kou::tools::RunScope {
        approver: Some(approver),
        ..Default::default()
    };
    let answer = async {
        let approval = loop {
            let asked = events
                .since(0, 50)
                .unwrap()
                .into_iter()
                .find_map(|event| match event {
                    PushEvent::Approval(approval) => Some(approval),
                    _ => None,
                });
            if let Some(approval) = asked {
                break approval;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        finish(
            &state,
            &state.push_runtime(),
            &events,
            &approval.request_id,
            ApprovalOutcome::Once,
            false,
            None,
        );
        approval
    };
    let (sent, asked) = rt
        .block_on(async {
            let both = async { tokio::join!(kou::tools::with_run_scope(scope, run()), answer) };
            tokio::time::timeout(Duration::from_secs(20), both).await
        })
        .expect("the script asked nobody");
    let sent = sent.unwrap().content;
    assert!(
        sent.contains("send-note") && sent.contains("hola"),
        "{sent}"
    );
    assert_eq!(asked.tool.as_deref(), Some("mcp"));

    manifest(json!({"readOnly": true}));
    let refused = rt.block_on(async { run().await }).unwrap().content;
    assert!(refused.contains("read-only"), "{refused}");
    composed.stop_mcp_reload();
    rt.block_on(composed.close_mcp());
    mcp_live::forget_mcp_manager(&data_dir);
}

#[test]
fn composition_wires_the_vault_model_classifier_when_a_profile_is_configured() {
    const SCRYPT: ScryptParams = ScryptParams {
        n: 1_024,
        r: 8,
        p: 1,
    };
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    create_pin_with_params(&data_dir, "123456", &SCRYPT).unwrap();
    let credential = add_credential(
        &data_dir,
        NewCredential::Login {
            title: "Shop".into(),
            identifier: "person@example.com".into(),
            domain: "example.com".into(),
            password: "s3cret-pass".into(),
        },
    )
    .unwrap()
    .id;
    let page = FakePage::new();
    let session = fake_browser_session(page.clone());
    let verdict = sse_text("[\"password\", \"identifier\"]");
    let transport = Scripted::new(vec![(200, verdict.clone()), (200, verdict)]);
    let requests = transport.requests.clone();
    let rt = runtime();
    let composed = rt
        .block_on(compose_with_transport_browser(
            base,
            transport,
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
            Some(session.clone()),
        ))
        .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let state = gateway_state(
        &data_dir,
        events.clone(),
        Arc::new(SessionStore::in_memory().unwrap()),
        None,
    );
    composed.binding.bind(&state, None);
    rt.block_on(session.open(
        "https://shop.example.com/login",
        false,
        kou::tools::browser::MAIN_RUN,
    ))
    .unwrap();
    let vault = composed.registry.get("vault").unwrap();
    let out = rt.block_on(async {
        tokio::join!(
            vault.run(json!({"action": "fill", "credentialId": credential})),
            async {
                let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                loop {
                    if let Some(PushEvent::Approval(approval)) = events
                        .since(0, 50)
                        .unwrap()
                        .into_iter()
                        .find(|e| matches!(e, PushEvent::Approval(_)))
                    {
                        finish(
                            &state,
                            &state.push_runtime(),
                            &events,
                            &approval.request_id,
                            ApprovalOutcome::Once,
                            false,
                            None,
                        );
                        return;
                    }
                    assert!(
                        tokio::time::Instant::now() < deadline,
                        "approval was not requested"
                    );
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        )
    });
    let output = out.0.unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["status"], json!("filled"), "{value}");
    assert_eq!(value["filled"], json!(["identifier", "password"]));
    assert_eq!(
        page.1.lock().unwrap().as_slice(),
        [Some("#password".to_owned()), Some("#email".to_owned())],
        "the model verdict overrode the heuristics"
    );
    let requests = requests.lock().unwrap();
    let request = requests
        .iter()
        .find(|request| {
            request["messages"][0]["content"]
                .as_str()
                .is_some_and(|text| text.contains("You classify the fields of a web page"))
        })
        .expect("vault classifier model call");
    assert_eq!(request["model"], json!("gpt-5"));
    assert_eq!(request["max_tokens"], json!(800));
    composed.stop_mcp_reload();
    rt.block_on(composed.close_mcp());
}

#[tokio::test]
async fn a_subagent_retries_a_failed_call_and_delivers_its_result_to_the_parent() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let transport = Scripted::new(vec![
        (503, "busy".to_owned()),
        (200, sse_text("Subagent answer")),
        (200, sse_text("The helper is done.")),
    ]);
    let requests = transport.requests.clone();
    let composed = compose_with_transport(
        base,
        transport,
        ComposeOptions {
            env: Some(test_env()),
            ..ComposeOptions::default()
        },
    )
    .await
    .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let state = gateway_state(
        &data_dir,
        events.clone(),
        Arc::new(open_store(&data_dir).unwrap()),
        Some(composed.turn_runner()),
    );
    composed.bind_gateway(&state);
    let output = composed
        .registry
        .get("delegate_task")
        .unwrap()
        .run(json!({"action": "start", "prompt": "Answer the question", "name": "helper"}))
        .await
        .unwrap();
    let result: Value = serde_json::from_str(&output.content).unwrap();
    let id = result["id"].as_str().unwrap().to_owned();
    let store = open_store(&data_dir).unwrap();
    let parent = store.default_session_id().unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let delivered = store
            .load_transcript(&parent)
            .unwrap()
            .iter()
            .any(|message| {
                message.name.as_deref() == Some("delegate_task")
                    && message.content.contains("Subagent answer")
                    && message.content.contains("[subagent-result:")
            });
        let woken = requests.lock().unwrap().len() >= 3;
        if delivered && woken {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "subagent result was not delivered: {} requests, {:?}",
            requests.lock().unwrap().len(),
            store.load_transcript(&parent).unwrap()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    {
        let requests = requests.lock().unwrap();
        assert_eq!(
            requests[0], requests[1],
            "the retry repeats the cached prefix"
        );
        assert!(requests[2].to_string().contains("Subagent answer"));
    }
    let child = store.load_transcript(&format!("session-{id}")).unwrap();
    assert!(
        child
            .iter()
            .any(|message| message.content.contains("[subagent-result:"))
    );
    let active_events: Vec<_> = events
        .since(0, 200)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::Subagents(active) => Some(active),
            _ => None,
        })
        .collect();
    assert!(
        active_events.iter().any(|event| {
            event.active == 1
                && event.session_id.as_deref() == Some(parent.as_str())
                && event
                    .items
                    .iter()
                    .any(|item| item.id == id && item.name == "helper")
        }),
        "missing active subagents event: {active_events:?}"
    );
    assert!(
        active_events
            .iter()
            .any(|event| event.active == 0 && event.items.is_empty()),
        "missing empty subagents event: {active_events:?}"
    );
    composed.stop_mcp_reload();
}

#[tokio::test]
async fn routine_runtime_runs_codemode_collector_and_notification_turn_canonically() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    fs::write(
        cwd.join("collect.mjs"),
        "return { cursor: \"c1\", events: [{ id: \"e1\", group: \"ops\", at: \"2026-12-02T10:00:00Z\", snapshot: \"disk full\" }] };",
    ).unwrap();
    let sessions = Arc::new(SessionStore::open(open_db(&data_dir).unwrap()));
    sessions.ensure_sessions().unwrap();
    let bound = sessions.default_session_id().unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let turns = Arc::new(Mutex::new(Vec::new()));
    let state = gateway_state(
        &data_dir,
        events,
        sessions.clone(),
        Some(Arc::new(CaptureRunner(turns.clone()))),
    );
    let composed = Arc::new(
        compose_with_transport(
            base,
            Scripted::new(Vec::new()),
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
        )
        .await
        .unwrap(),
    );
    composed.bind_gateway(&state);
    create_routine_job(
        &data_dir,
        RoutineJobDef {
            name: "watch".into(),
            schedule: Some(Schedule::Events),
            prompt: "Handle the case.".into(),
            session_id: Some(bound.clone()),
            notifications: Some(RoutineNotifications {
                script_path: "collect.mjs".into(),
                runtime: Some("codemode".into()),
                interval_ms: 1000,
                prompt: "Read the feed.".into(),
                target: Some("session".into()),
                cooldown_ms: None,
                max_wait_ms: None,
            }),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    composed.start_routines();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let text = loop {
        if let Some((session, text)) = turns.lock().unwrap().first().cloned() {
            assert_eq!(session, bound);
            break text;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "notification turn was not dispatched"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    composed.stop_routines();
    composed.drain_routines().await;
    composed.stop_mcp_reload();
    assert!(text.contains("## Notification case") && text.contains("disk full"));
    let transcript = sessions.load_transcript(&bound).unwrap();
    assert!(transcript.iter().any(|message| {
        message.name.as_deref() == Some(NOTIFICATION_MESSAGE_NAME) && message.content == text
    }));
    let case_id = text
        .split("Case ")
        .nth(1)
        .unwrap()
        .split(" revision")
        .next()
        .unwrap()
        .to_owned();
    let marker = NotificationMarker {
        id: case_id,
        revision: 1,
    };
    let saved = notification_session(&data_dir, "watch", &marker)
        .unwrap()
        .unwrap();
    assert_eq!(saved.phase, RoutinePhase::Complete);
    assert_eq!(saved.report.unwrap().status.as_deref(), Some("success"));
}

#[tokio::test]
async fn after_a_restart_a_cut_notification_goes_on_and_a_lost_one_returns_to_the_queue() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let sessions = Arc::new(SessionStore::open(open_db(&data_dir).unwrap()));
    sessions.ensure_sessions().unwrap();
    let bound = sessions.default_session_id().unwrap();
    let turns = Arc::new(Mutex::new(Vec::new()));
    let state = gateway_state(
        &data_dir,
        Arc::new(EventStore::in_memory().unwrap()),
        sessions.clone(),
        Some(Arc::new(CaptureRunner(turns.clone()))),
    );
    let options = ComposeOptions {
        env: Some(test_env()),
        ..ComposeOptions::default()
    };
    let composed = compose_with_transport(base, Scripted::new(Vec::new()), options).await;
    let composed = Arc::new(composed.unwrap());
    composed.bind_gateway(&state);
    let job = create_routine_job(
        &data_dir,
        RoutineJobDef {
            name: "watch".into(),
            schedule: Some(Schedule::Events),
            prompt: "Handle the case.".into(),
            session_id: Some(bound.clone()),
            notifications: Some(RoutineNotifications {
                script_path: "collect.mjs".into(),
                runtime: Some("codemode".into()),
                interval_ms: 3_600_000,
                prompt: "Read the feed.".into(),
                target: Some("session".into()),
                cooldown_ms: None,
                max_wait_ms: None,
            }),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    let inbox = NotificationInboxJob::from_job(&job);
    let event = |id: &str| NotificationBatchEvent {
        id: id.into(),
        group: Some(id.into()),
        at: "2026-12-02T10:00:00Z".into(),
        snapshot: format!("{id} is full"),
    };
    let batch = NotificationBatch {
        cursor: None,
        events: vec![event("disk"), event("mail")],
    };
    ingest_notification_batch(&data_dir, &inbox, &batch).unwrap();
    let later = chrono::Utc::now().timestamp_millis() + 3_600_000;
    let items = list_notification_cases_at(&data_dir, &inbox, 10, 0, later).unwrap();
    assert_eq!(items.len(), 2);
    for item in &items {
        assert!(mark_notification_dispatched(&data_dir, &inbox, &item.id, item.revision).unwrap());
    }
    let cut = items.iter().find(|item| item.group == "disk").unwrap();
    let text = kou::routine::notification_case_text(&job, cut, true);
    let mut saved = TurnCheckpoint::new(
        "t1",
        TurnOwner::Chat,
        bound.clone(),
        "push",
        "system",
        "notice",
        text.clone(),
    );
    saved.name = Some(NOTIFICATION_MESSAGE_NAME.into());
    create_turn_checkpoint_store(&data_dir)
        .save(&saved)
        .unwrap();

    composed.start_routines();
    let marker = NotificationMarker {
        id: cut.id.clone(),
        revision: cut.revision,
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while notification_session(&data_dir, "watch", &marker)
        .unwrap()
        .is_none()
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the cut turn did not go on"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    composed.stop_routines();
    composed.drain_routines().await;
    composed.stop_mcp_reload();
    assert_eq!(*turns.lock().unwrap(), [(bound, text)]);
    let taken = list_dispatched_notification_cases(&data_dir, &inbox).unwrap();
    let taken: Vec<&str> = taken.iter().map(|item| item.id.as_str()).collect();
    assert_eq!(
        taken,
        [cut.id.as_str()],
        "the other case waits for its next try"
    );
}

#[tokio::test]
async fn composed_dreaming_run_closes_with_the_canonical_outcome() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let composed = compose_with_transport(
        base,
        Scripted::new(vec![
            (200, sse_text("Night text")),
            (200, sse_text("Still text")),
        ]),
        ComposeOptions {
            env: Some(test_env()),
            ..ComposeOptions::default()
        },
    )
    .await
    .unwrap();
    let date = kou::memory::dreaming_date(chrono::Local::now());
    let job = default_dreaming_record("2026-01-01T00:00:00.000Z");
    let opts = kou::routine::RoutineExecuteOptions {
        report: Some(Arc::new(Mutex::new(RoutineReport::default()))),
        ..kou::routine::RoutineExecuteOptions::default()
    };
    composed.routine.agent.executor()(job, "Run the night".into(), opts)
        .await
        .unwrap();
    let log = fs::read_to_string(data_dir.join("dreaming").join(date).join("log.md")).unwrap();
    assert!(log.contains("## unfinished missing routine log"), "{log}");
    composed.stop_mcp_reload();
}

#[tokio::test]
async fn codemode_collector_accepts_an_injected_fake_runtime() {
    let dir = TempDir::new().unwrap();
    fs::write(dir.path().join("collect.mjs"), "").unwrap();
    let job = create_routine_job(
        dir.path(),
        RoutineJobDef {
            name: "watch".into(),
            schedule: Some(Schedule::Events),
            prompt: "Handle.".into(),
            notifications: Some(RoutineNotifications {
                script_path: "collect.mjs".into(),
                runtime: Some("codemode".into()),
                interval_ms: 1000,
                prompt: "Read.".into(),
                target: None,
                cooldown_ms: None,
                max_wait_ms: None,
            }),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    let mut deps = CollectorDeps::new(dir.path(), Arc::new(|_| true));
    deps.workdir_root = Some(dir.path().to_path_buf());
    deps.policy = Some(Policy::new(PolicyOptions::default()));
    deps.run_codemode = Some(Arc::new(|code| {
        assert!(code.starts_with("const cursor = \"\";\n"));
        Box::pin(async {
            Ok(
                json!({"cursor": "c1", "events": [{"id": "e1", "at": "2026-12-02T10:00:00Z", "snapshot": "seen"}]}),
            )
        })
    }));
    NotificationCollector::new(deps)
        .collect(job.clone())
        .await
        .unwrap();
    let inbox = NotificationInboxJob::from_job(&job);
    assert_eq!(
        get_notification_cursor(dir.path(), &inbox)
            .unwrap()
            .as_deref(),
        Some("c1")
    );
}

#[tokio::test]
async fn composed_browser_handoff_hub_is_shared_with_the_gateway_live_route() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let composed = compose_with_transport(
        base,
        Scripted::new(Vec::new()),
        ComposeOptions {
            env: Some(test_env()),
            ..ComposeOptions::default()
        },
    )
    .await
    .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let state = gateway_state(
        &data_dir,
        events.clone(),
        Arc::new(SessionStore::in_memory().unwrap()),
        None,
    );
    composed.bind_gateway(&state);
    assert!(!kou::gateway::browser::browser_hub_for(&state).active());

    let (controller, signal) = AbortController::new();
    let hub = composed.browser_handoff.clone();
    let pending = tokio::spawn(async move {
        hub.request("Sign in please", "run-1", Some(&signal), Some("chat-7"))
            .await
    });
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let request = loop {
        if let Some(event) =
            events
                .since(0, 50)
                .unwrap()
                .into_iter()
                .find_map(|event| match event {
                    PushEvent::Handoff(handoff)
                        if handoff.session_id.as_deref() == Some("chat-7") =>
                    {
                        Some(handoff)
                    }
                    _ => None,
                })
        {
            break event;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "handoff was not published"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert_eq!(request.message, "Sign in please");
    assert!(composed.browser_handoff.active());
    assert!(kou::gateway::browser::browser_hub_for(&state).active());

    controller.abort();
    let outcome = tokio::time::timeout(Duration::from_secs(3), pending)
        .await
        .expect("handoff did not settle")
        .unwrap()
        .unwrap();
    assert_eq!(outcome, HandoffOutcome::Cancelled);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let closed = events.since(0, 50).unwrap().into_iter().any(|event| {
            matches!(
                event,
                PushEvent::HandoffDone(done)
                    if done.handoff_id == request.handoff_id
                        && done.status == kou_protocol::HandoffStatus::Cancelled
            )
        });
        if closed {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "handoff-done was not published"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    composed.stop_mcp_reload();
}

#[tokio::test]
async fn subagent_startup_sweeps_expired_and_resumes_runs_and_pending_notices() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let store = open_store(&data_dir).unwrap();
    let parent = store.default_session_id().unwrap();
    let expired = create_session(
        &data_dir,
        &kou::subagents::SessionSpec::new("expired", "Old helper"),
    )
    .unwrap();
    let db = open_db(&data_dir).unwrap();
    db.execute(
        "UPDATE agent_sessions SET last_used_at = ?1 WHERE id = ?2",
        rusqlite::params!["2020-01-01T00:00:00.000Z", expired.id],
    )
    .unwrap();
    let live = create_session(
        &data_dir,
        &kou::subagents::SessionSpec::new("resume-me", "Resume helper"),
    )
    .unwrap();
    let run = SubagentRun::normal(&live, "", &parent, false, "Resume the task", "");
    save_subagent_run(&data_dir, &run).unwrap();
    let notice = PendingSubagentResult {
        id: "old-child".to_owned(),
        at: "2026-01-02T03:04:05.000Z".to_owned(),
        ok: true,
    };
    let old = SubagentOutcome {
        id: "old-child".to_owned(),
        goal: "old goal".to_owned(),
        ok: true,
        result: "old result".to_owned(),
    };
    record_pending_subagent_result(
        &data_dir,
        &parent,
        &notice,
        &subagent_result_message(&old, &notice.at),
    )
    .unwrap();

    let composed = compose_with_transport(
        base,
        Scripted::new(vec![(200, sse_text("Resumed answer"))]),
        ComposeOptions {
            env: Some(test_env()),
            ..ComposeOptions::default()
        },
    )
    .await
    .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let turns = Arc::new(RecordedTurns::default());
    let state = gateway_state(
        &data_dir,
        events.clone(),
        Arc::new(SessionStore::open(open_db(&data_dir).unwrap())),
        Some(turns.clone()),
    );
    composed.bind_gateway(&state);
    composed.start_subagents();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let transcript = store.load_transcript(&parent).unwrap();
        let resumed = transcript.iter().any(|message| {
            message.name.as_deref() == Some("delegate_task")
                && message.content.contains("Resumed answer")
        });
        let noticed = turns.0.lock().unwrap().iter().any(|(session, text)| {
            *session == parent && text.contains("[subagent notice]") && text.contains("old-child")
        });
        if resumed && noticed {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "resume or pending notice missing; transcript={transcript:?} events={:?}",
            events.since(0, 100).unwrap()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        get_session(&data_dir, &expired.id, "").unwrap().is_none(),
        "expired session was not closed by the startup sweep"
    );
    assert!(
        list_pending_subagent_results(&data_dir, &parent)
            .unwrap()
            .is_empty()
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !list_subagent_runs(&data_dir).unwrap().is_empty() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "resumed run did not finish"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    composed.drain_subagents().await;
    composed.stop_mcp_reload();
}

#[tokio::test]
async fn goal_subagent_uses_the_llm_reviewer_before_delivering_to_the_parent() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let transport = Scripted::new(vec![
        (200, sse_text("I verified the report.")),
        (
            200,
            sse_tool_call("call_review", "review_result", r#"{"verdict":"completed"}"#),
        ),
        (200, sse_text("Verified.")),
    ]);
    let requests = transport.requests.clone();
    let composed = compose_with_transport(
        base,
        transport,
        ComposeOptions {
            env: Some(test_env()),
            ..ComposeOptions::default()
        },
    )
    .await
    .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let state = gateway_state(
        &data_dir,
        events.clone(),
        Arc::new(SessionStore::open(open_db(&data_dir).unwrap())),
        None,
    );
    composed.bind_gateway(&state);
    let output = composed
        .registry
        .get("delegate_task")
        .unwrap()
        .run(json!({
            "action": "start",
            "goal": true,
            "prompt": "Verify the report",
            "name": "goal-helper"
        }))
        .await
        .unwrap();
    let result: Value = serde_json::from_str(&output.content).unwrap();
    let id = result["id"].as_str().unwrap().to_owned();
    let store = open_store(&data_dir).unwrap();
    let parent = store.default_session_id().unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let delivered = store
            .load_transcript(&parent)
            .unwrap()
            .iter()
            .any(|message| {
                message.name.as_deref() == Some("delegate_task")
                    && message.content.contains("[subagent finished]")
                    && message.content.contains("I verified the report.")
            });
        if delivered {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "goal result was not delivered after review"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let requests = requests.lock().unwrap();
    let reviewer = requests
        .iter()
        .find(|request| {
            request["messages"][0]["content"]
                .as_str()
                .is_some_and(|system| system.contains("# You are the reviewer"))
        })
        .expect("reviewer model call");
    assert_eq!(reviewer["model"], "gpt-5");
    let tools: Vec<&str> = reviewer["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["function"]["name"].as_str())
        .collect();
    assert!(tools.contains(&"review_result"), "{tools:?}");
    assert!(tools.contains(&"read"), "{tools:?}");
    assert!(tools.contains(&"browser"), "{tools:?}");
    assert!(tools.contains(&"codemode"), "{tools:?}");
    assert!(!tools.contains(&"write"), "{tools:?}");
    assert!(!tools.contains(&"routine"), "{tools:?}");
    assert!(!tools.contains(&"delegate_task"), "{tools:?}");
    let child = store.load_transcript(&format!("session-{id}")).unwrap();
    assert!(
        child
            .iter()
            .any(|message| message.name.as_deref() == Some("delegate_task"))
    );
    composed.stop_mcp_reload();
}

#[tokio::test]
async fn subagent_shutdown_aborts_and_drains_running_workers() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let composed = Arc::new(
        compose_with_transport(
            base,
            PendingTransport,
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
        )
        .await
        .unwrap(),
    );
    let output = composed
        .registry
        .get("delegate_task")
        .unwrap()
        .run(json!({"action": "start", "prompt": "Wait forever", "name": "slow"}))
        .await
        .unwrap();
    let result: Value = serde_json::from_str(&output.content).unwrap();
    let id = result["id"].as_str().unwrap().to_owned();
    assert!(composed.subagents.is_active(&id));
    composed.abort_subagents();
    tokio::time::timeout(Duration::from_secs(3), composed.drain_subagents())
        .await
        .expect("subagent drain timed out");
    assert!(!composed.subagents.is_active(&id));
    assert!(
        list_subagent_runs(&data_dir)
            .unwrap()
            .iter()
            .any(|run| run.session_id == id),
        "the interrupted run must stay recoverable"
    );
    composed.stop_mcp_reload();
}

#[tokio::test]
async fn an_interrupted_routine_continues_its_saved_run_without_repeating_the_call() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let job = create_routine_job(
        &data_dir,
        RoutineJobDef {
            name: "digest".into(),
            schedule: Some(Schedule::Daily { hour: 3, minute: 0 }),
            prompt: "Write the digest.".into(),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    let mut session =
        kou::routine::begin_routine_session(&data_dir, "digest", Some(job), "scheduled", None)
            .unwrap();
    session.phase = RoutinePhase::Model;
    session.user_message = Some("Write the digest.".into());
    session.messages = Some(vec![
        json!({"role": "user", "content": "Write the digest."}),
    ]);
    kou::routine::save_routine_call(
        &data_dir,
        &mut session,
        "call_1",
        "bash",
        json!({"command": "publish"}),
    )
    .unwrap();
    let transport = Scripted::new(vec![
        (200, sse_text("Digest checked.")),
        (200, sse_text("Nothing else.")),
    ]);
    let requests = transport.requests.clone();
    let composed = Arc::new(
        compose_with_transport(
            base,
            transport,
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
        )
        .await
        .unwrap(),
    );
    composed.start_routines();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let saved = loop {
        let saved = kou::routine::latest_routine_session(&data_dir, "digest", false)
            .unwrap()
            .unwrap();
        if saved.phase == RoutinePhase::Complete {
            break saved;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the saved run did not continue"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    composed.stop_routines();
    composed.drain_routines().await;
    composed.stop_mcp_reload();
    assert_eq!(saved.id, session.id);
    let requests = requests.lock().unwrap();
    let sent = requests[0]["messages"].as_array().unwrap();
    assert_eq!(sent[1]["content"], "Write the digest.");
    assert_eq!(sent[2]["tool_calls"][0]["function"]["name"], "bash");
    assert!(
        sent[3]["content"]
            .as_str()
            .unwrap()
            .contains("effect is unknown")
    );
    assert!(requests[1].to_string().contains("Call `routine log` now"));
    assert_eq!(requests[0]["tools"], requests[1]["tools"]);
}

#[tokio::test]
async fn a_background_task_belongs_to_its_chat_and_is_reviewed_there_when_due() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let sessions = Arc::new(SessionStore::open(open_db(&data_dir).unwrap()));
    sessions.ensure_sessions().unwrap();
    let chat = sessions.create_session("Garden").unwrap().id;
    let reminder = json!({"kind": "message", "bubbles": [{"text": "Water the plants today."}]});
    let answer = sse_tool_call("call_1", "send_message", &reminder.to_string());
    let composed = Arc::new(
        compose_with_transport(
            base,
            Scripted::new(vec![(200, answer)]),
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
        )
        .await
        .unwrap(),
    );
    let events = Arc::new(EventStore::in_memory().unwrap());
    let state = gateway_state(&data_dir, events.clone(), sessions.clone(), None);
    composed.bind_gateway(&state);
    let scope = kou::tools::RunScope {
        chat_session_id: Some(chat.clone()),
        routine_name: Some("digest".into()),
        ..Default::default()
    };
    let todo = composed.registry.get("todo").unwrap();
    let add = json!({
        "action": "add", "title": "Water the plants", "nextCheckAt": "2026-01-02T08:00:00Z"
    });
    let added = kou::tools::with_run_scope(scope, todo.run(add))
        .await
        .unwrap();
    let added: Value = serde_json::from_str(&added.content).unwrap();
    assert_eq!(added["item"]["sessionId"], json!(chat));
    let notice = &sessions.load_transcript(&chat).unwrap()[0];
    assert!(notice.content.starts_with("[todo created]") && notice.content.ends_with("by: digest"));

    composed.start_routines();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let delivered = |event: &PushEvent| {
        matches!(event, PushEvent::Notice(notice)
        if notice.text == "Water the plants today." && notice.session_id.as_deref() == Some(&chat))
    };
    while !events.since(0, 100).unwrap().iter().any(delivered) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the due task was not reviewed"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    composed.stop_routines();
    composed.drain_routines().await;
    composed.stop_mcp_reload();
}
