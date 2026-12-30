// Composed lifecycle stop, administrative CLI smoke and gateway approver/questioner binding.
use std::collections::BTreeMap;
use std::fs;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use kou::app::{
    ComposeOptions, GatewayStop, RoutineStop, StopDeps, ToolsStop, bootstrap_app_with,
    compose_with_transport, create_stop_handler,
};
use kou::config::Config;
use kou::gateway::devices::{DeviceStore, StoreTokens};
use kou::gateway::event_store::EventStore;
use kou::gateway::push::approvals::{ApprovalOutcome, finish};
use kou::gateway::push::questions::{open_question, settle_question};
use kou::gateway::router::GatewayState;
use kou::gateway::turn::TurnRequest;
use kou::gateway::{CallRegistry, DefaultCallPipeline, TicketStore};
use kou::llm::stream::{Transport, TransportResponse};
use kou::session::SessionStore;
use kou::storage::open_db;
use kou::tools::registry::ApprovalRequest;
use kou_protocol::PushEvent;
use serde_json::json;
use tempfile::TempDir;

#[derive(Clone)]
struct IdleTransport;

impl Transport for IdleTransport {
    async fn post(
        &self,
        _url: &str,
        _headers: BTreeMap<String, String>,
        _body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        Err("no model call expected".to_owned())
    }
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
fn composed_lifecycle_stops_the_scheduler_tools_and_releases_the_lock() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let rt = runtime();
    let composed = Arc::new(
        rt.block_on(compose_with_transport(
            base.clone(),
            IdleTransport,
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
        ))
        .unwrap(),
    );
    rt.block_on(async {
        composed.start_routines();
        tokio::task::yield_now().await;
    });
    let base_for_release = base.clone();
    let mut deps = StopDeps::new(Arc::new(move || base_for_release.release_instance_lock()));
    let routine = composed.clone();
    deps.routine = Some(RoutineStop {
        stop: Arc::new(move || routine.stop_routines()),
        drain: Arc::new({
            let routine = composed.clone();
            move || {
                let routine = routine.clone();
                Box::pin(async move { routine.drain_routines().await })
            }
        }),
    });
    let mcp = composed.clone();
    deps.mcp_stop = Some(Arc::new(move || mcp.stop_mcp_reload()));
    deps.gateway = Some(GatewayStop {
        close: Arc::new(|| {}),
        abort_in_progress: Arc::new(|| {}),
        drain: Arc::new(|| Box::pin(async {})),
    });
    let tools = composed.clone();
    deps.tools = Some(ToolsStop {
        processes: Arc::new({
            let tools = tools.clone();
            move || {
                let tools = tools.clone();
                Box::pin(async move { tools.shutdown_tools().await })
            }
        }),
        browser: Arc::new(|| Box::pin(async {})),
        mcp: Arc::new(|| Box::pin(async {})),
    });
    let stop = create_stop_handler(deps);
    rt.block_on(stop.stop());
    assert!(!base.holds_instance_lock());
}

#[test]
fn binary_cli_help_and_pair_smoke() {
    let dir = TempDir::new().unwrap();
    let binary = env!("CARGO_BIN_EXE_kou");
    let help = Command::new(binary)
        .arg("--help")
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert!(help.status.success());
    let text = String::from_utf8_lossy(&help.stdout);
    assert!(text.contains("kou serve") && text.contains("kou pair"));
    let seeded = {
        let store = DeviceStore::open(open_db(&dir.path().join("data")).unwrap());
        store
            .new_pair_code(kou::gateway::devices::now_ms())
            .unwrap()
    };
    let pair = Command::new(binary)
        .arg("pair")
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert!(
        pair.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&pair.stderr)
    );
    let text = String::from_utf8_lossy(&pair.stdout);
    let code = text
        .lines()
        .find_map(|line| line.strip_prefix("Code: "))
        .expect("code line");
    assert_eq!(code.trim(), seeded, "pair reads the current code");
    let store = DeviceStore::open(open_db(&dir.path().join("data")).unwrap());
    assert!(
        store
            .current_code(kou::gateway::devices::now_ms())
            .unwrap()
            .is_some(),
        "pair keeps the current code"
    );
}
#[test]
fn gateway_binding_routes_approvals_and_questions_through_push_events() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let rt = runtime();
    let composed = rt
        .block_on(compose_with_transport(
            base,
            IdleTransport,
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
        ))
        .unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let state = gateway_state(&data_dir, events.clone(), sessions.clone());
    composed.bind_gateway(&state);

    let approver = composed.binding.approver();
    rt.block_on(async {
        let request = ApprovalRequest {
            tool: "bash".to_owned(),
            reason: "runs a command".to_owned(),
            args: serde_json::json!({"command": "echo hi"}),
            shown: None,
            about: None,
            vault: None,
            reason_code: None,
            reason_params: None,
            recovery: None,
        };
        let pending = {
            let approver = approver.clone();
            tokio::spawn(async move { approver.ask(&request).await })
        };
        let mut request_id = None;
        for _ in 0..100 {
            if let Some(PushEvent::Approval(event)) = events
                .since(0, 20)
                .unwrap()
                .into_iter()
                .find(|event| matches!(event, PushEvent::Approval(_)))
            {
                request_id = Some(event.request_id);
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let request_id = request_id.expect("approval event");
        let runtime = state.push_runtime();
        assert!(finish(
            &state,
            &runtime,
            &events,
            &request_id,
            ApprovalOutcome::Once,
            false,
            None,
        ));
        assert_eq!(pending.await.unwrap(), kou::tools::ApprovalAnswer::Once);
    });

    let questioner = composed.binding.questioner();
    let sessions_for_ask = sessions.clone();
    let events_for_ask = events.clone();
    rt.block_on(async {
        let turn = TurnRequest {
            session_id: kou::session::LEGACY_SESSION_ID.to_owned(),
            text: "continue".to_owned(),
            user_message_id: 1,
            reply_to: None,
            todo: None,
            retry: false,
            name: None,
            resume: None,
            voice: None,
            events: events_for_ask.clone(),
            sessions: sessions_for_ask,
        };
        let input = json!({"questions": [{"question": "Continue?", "options": ["Yes", "No"]}]});
        let pending = tokio::spawn(async move { questioner.ask(&turn, &input).await });
        let mut question = None;
        for _ in 0..100 {
            if let Some(PushEvent::Question(event)) = events_for_ask
                .pending()
                .unwrap()
                .into_iter()
                .find(|event| matches!(event, PushEvent::Question(_)))
            {
                question = open_question(&events_for_ask, event.id);
                if question.is_some() {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let question = question.expect("question event");
        let runtime = state.push_runtime();
        let reply: serde_json::Value =
            serde_json::from_str(&pending.await.unwrap().unwrap()).unwrap();
        assert_eq!(reply["status"], "pending");
        assert_eq!(reply["id"], question.id);
        assert_eq!(reply["question"], "Continue?");
        assert_eq!(reply["options"], json!(["Yes", "No"]));
        settle_question(
            &state,
            &runtime,
            &events_for_ask,
            &question,
            Some(vec!["Yes".to_owned()]),
            false,
        )
        .unwrap();
    });
}
