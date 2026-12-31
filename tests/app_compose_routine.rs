// Routine scheduler execution with a fake model transport and live settings invalidation.
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::sync::{Arc, Mutex};

use kou::app::{ComposeOptions, bootstrap_app_with, compose_with_transport};
use kou::config::Config;
use kou::gateway::devices::{DeviceStore, StoreTokens};
use kou::gateway::event_store::EventStore;
use kou::gateway::router::GatewayState;
use kou::gateway::{CallRegistry, DefaultCallPipeline, TicketStore};
use kou::llm::stream::{Transport, TransportResponse};
use kou::routine::{
    RoutineJobDef, RoutineScheduler, Schedule, define_routine_job, save_routine_jobs,
};
use kou::session::SessionStore;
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
fn routine_scheduler_runs_the_agent_and_delivers_a_notice_to_the_feed() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let log_args = json!({
        "action": "log",
        "name": "digest",
        "summary": "All good",
        "status": "success"
    })
    .to_string();
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_1", "routine", &log_args)),
        (200, sse_text("Routine answer")),
    ]);
    let requests = transport.requests.clone();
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
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let state = gateway_state(&data_dir, events.clone(), sessions);
    composed.bind_gateway(&state);

    let job = define_routine_job(RoutineJobDef {
        name: "digest".to_owned(),
        title: Some("Daily digest".to_owned()),
        schedule: Some(Schedule::Daily { hour: 8, minute: 0 }),
        prompt: "Review today's notes.".to_owned(),
        ..RoutineJobDef::default()
    })
    .unwrap();
    save_routine_jobs(&data_dir, std::slice::from_ref(&job)).unwrap();
    let mut scheduler = RoutineScheduler::new(data_dir.clone(), composed.routine.runner.clone());
    scheduler.sync(std::slice::from_ref(&job));
    scheduler.start();
    let outcome = rt.block_on(scheduler.run_now("digest")).unwrap();
    assert!(outcome.ok, "routine failed: {:?}", outcome.error);
    assert_eq!(outcome.result.as_deref(), Some("delivered"));
    assert_eq!(outcome.summary.as_deref(), Some("All good"));
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let system = requests[0]["messages"][0]["content"].as_str().unwrap();
    assert!(system.contains("routine"), "{system}");
    let user = requests[0]["messages"].as_array().unwrap().last().unwrap()["content"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(user.contains("Review today's notes."), "{user}");
    drop(requests);
    let events = events.since(0, 50).unwrap();
    assert!(
        events.iter().any(
            |event| matches!(event, PushEvent::Notice(notice) if notice.text == "Routine answer")
        ),
        "no routine notice in {events:?}"
    );
}

#[test]
fn live_settings_apply_validate_and_invalidate_runtime_state() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = base(&cwd, config);
    let rt = runtime();
    let composed = rt
        .block_on(compose_with_transport(
            base,
            Scripted::new(Vec::new()),
            ComposeOptions {
                env: Some(test_env()),
                ..ComposeOptions::default()
            },
        ))
        .unwrap();
    let live = composed.live.clone();
    let telemetry = composed.base.telemetry.clone();
    let initial_generation = live.generation();
    let initial_memory = live.memory_generation();
    let snapshot = live
        .apply_patch(
            &json!({
                "compactionThreshold": 0.55,
                "memory": {"embedder": {
                    "provider": "http",
                    "baseUrl": "https://embed.example.test/v1",
                    "model": "embed-1",
                    "apiKey": "sk-embed"
                }},
                "voice": {"provider": "openai", "language": "es"}
            }),
            telemetry.clone(),
        )
        .unwrap();
    assert_eq!(snapshot.compaction_threshold, 0.55);
    assert_eq!(live.compaction_threshold(), 0.55);
    assert_eq!(snapshot.memory.embedder.provider, "http");
    assert!(snapshot.memory.embedder.has_key);
    assert_eq!(snapshot.voice.provider, "openai");
    assert!(live.generation() > initial_generation);
    assert!(live.memory_generation() > initial_memory);
    let state = live.state();
    assert_eq!(
        state
            .search_choice
            .embedder
            .as_ref()
            .unwrap()
            .model
            .as_deref(),
        Some("embed-1")
    );
    assert!(
        live.apply_patch(&json!({"compactionThreshold": 2.0}), telemetry.clone())
            .is_err()
    );
    assert_eq!(live.compaction_threshold(), 0.55);

    // A settings change written by the gateway/CLI is picked up by the watcher refresh.
    kou::app::settings::write_tuning_choice(
        &composed.base.data_dir,
        &kou::app::settings::TuningChoice {
            compaction_threshold: Some(0.65),
            context_window: None,
        },
    );
    kou::app::settings::write_search_choice(
        &composed.base.data_dir,
        &kou::app::settings::SearchChoice {
            embedder: Some(kou::app::settings::EmbedderChoice {
                provider: Some("local".to_owned()),
                ..kou::app::settings::EmbedderChoice::default()
            }),
            ..kou::app::settings::SearchChoice::default()
        },
    );
    let before = live.memory_generation();
    assert!(live.refresh());
    assert_eq!(live.compaction_threshold(), 0.65);
    assert!(live.memory_generation() > before);
    let mut telemetry_state = kou::telemetry::read_telemetry_state(&composed.base.data_dir);
    telemetry_state.enabled = false;
    kou::telemetry::write_telemetry_state(&composed.base.data_dir, &telemetry_state).unwrap();
    let _ = live.refresh();
    assert!(live.sync_telemetry(&telemetry));
    assert!(!composed.base.telemetry.enabled());
}
