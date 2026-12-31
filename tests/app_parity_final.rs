//! Production composition parity: call wiring, codemode classify and startup recovery.
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kou::app::{ComposeOptions, bootstrap_app_with, compose_with_transport};
use kou::config::{Config, ModelDecisionTarget};
use kou::gateway::call::InviteEvent;
use kou::gateway::push::voice_uploads::{VoiceUploadMetadata, voice_upload_dir, voice_upload_path};
use kou::gateway::{
    CallRegistry, DefaultCallPipeline, GatewayState, NoopTurnRunner, TicketStore,
    event_store::EventStore,
};
use kou::llm::stream::{Transport, TransportResponse};
use kou::session::{SessionStore, TranscriptRole};
use kou::storage::open_db;
use kou::tools::run_scope::{RunScope, with_run_scope};
use kou_protocol::PushEvent;
use serde_json::{Value, json};
use tempfile::TempDir;

#[derive(Clone)]
struct Scripted {
    answers: Arc<Mutex<VecDeque<(u16, String)>>>,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

impl Scripted {
    fn new(answers: Vec<(u16, String)>) -> Self {
        Scripted {
            answers: Arc::new(Mutex::new(answers.into())),
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl Transport for Scripted {
    async fn post(
        &self,
        url: &str,
        _headers: BTreeMap<String, String>,
        body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        let parsed = serde_json::from_slice(&body).unwrap_or(Value::Null);
        self.calls.lock().unwrap().push((url.to_owned(), parsed));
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

fn base(cwd: &std::path::Path, config: Config) -> Arc<kou::app::AppBase> {
    Arc::new(bootstrap_app_with(cwd, config, &BTreeMap::new()).unwrap())
}

fn workspace(dir: &TempDir) -> (std::path::PathBuf, Config) {
    let cwd = dir.path().join("project");
    fs::create_dir_all(&cwd).unwrap();
    (cwd, configured())
}

fn gateway_state(
    data_dir: &std::path::Path,
    devices: Vec<String>,
    events: Arc<EventStore>,
    sessions: Arc<SessionStore>,
) -> Arc<GatewayState> {
    Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-test".to_owned(),
        instance_name: None,
        devices: Arc::new(devices.into_iter().collect::<HashSet<_>>()),
        tickets: TicketStore::default(),
        host_admin_token: None,
        pairing: None,
        device_admin: None,
        events: Some(events),
        sessions: Some(sessions),
        model_profiles: vec!["default".to_owned()],
        turn_runner: Some(Arc::new(NoopTurnRunner)),
        data_dir: Some(data_dir.to_path_buf()),
        cwd: Some(data_dir.to_path_buf()),
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

#[tokio::test]
async fn composed_call_tool_rings_through_bound_gateway_invites() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let composed = compose_with_transport(
        base(&cwd, config),
        Scripted::new(Vec::new()),
        ComposeOptions {
            env: Some(test_env()),
            ..ComposeOptions::default()
        },
    )
    .await
    .unwrap();
    let tool = composed
        .registry
        .get("call")
        .expect("call tool is composed");
    assert_eq!(tool.parameters()["required"], json!(["reason"]));
    assert_eq!(
        tool.parameters()["properties"]["reason"]["maxLength"],
        json!(500)
    );
    assert_eq!(
        tool.parameters()["properties"]["context"]["maxLength"],
        json!(2000)
    );
    assert!(
        tool.description()
            .contains("Workers may call only when the situation cannot wait for the base agent.")
    );

    let unbound = tool.run(json!({"reason": "urgent"})).await.unwrap();
    let unbound: Value = serde_json::from_str(&unbound.content).unwrap();
    assert_eq!(unbound["answered"], json!(false));
    assert_eq!(unbound["reason"], json!("The push channel is unavailable."));

    let data_dir = composed.base.data_dir.clone();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let state = gateway_state(
        &data_dir,
        vec!["device-1".to_owned()],
        events,
        Arc::new(SessionStore::open(open_db(&data_dir).unwrap())),
    );
    composed.bind_gateway(&state);
    let published = Arc::new(Mutex::new(Vec::<InviteEvent>::new()));
    let captured = published.clone();
    state.calls.invites().configure(
        Arc::new(move |event| captured.lock().unwrap().push(event)),
        None,
        Some(Duration::from_secs(5)),
    );
    let run = tokio::spawn(async move {
        let tool = composed.registry.get("call").unwrap();
        with_run_scope(
            RunScope {
                chat_session_id: Some("chat-42".to_owned()),
                ..RunScope::default()
            },
            async move {
                tool.run(json!({"reason": "urgent", "context": "details"}))
                    .await
            },
        )
        .await
    });
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let call_id = loop {
        if let Some(InviteEvent::Request {
            call_id, reason, ..
        }) = published.lock().unwrap().first()
        {
            assert_eq!(reason, "urgent");
            break call_id.clone();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "invite was not published"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    let identity = state.calls.take_invite(&call_id).expect("ringing invite");
    assert_eq!(identity.chat_session_id.as_deref(), Some("chat-42"));
    assert_eq!(identity.context.as_deref(), Some("urgent\n\ndetails"));
    state.calls.hang_up_invite(&call_id);
    let output = tokio::time::timeout(Duration::from_secs(2), run)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["answered"], json!(true));
    assert_eq!(value["id"], json!(call_id));
}

#[tokio::test]
async fn composed_codemode_exposes_classify_only_through_its_host_bridge() {
    let dir = TempDir::new().unwrap();
    let (cwd, mut config) = workspace(&dir);
    config.decision_model = ModelDecisionTarget {
        provider: "openai".to_owned(),
        model: "decision-1".to_owned(),
    };
    let transport = Scripted::new(vec![
        (
            200,
            r#"{"model":"decision-1","answers":{"mood":"positive"}}"#.to_owned(),
        ),
        (
            200,
            r#"{"model":"decision-2","answers":{"mood":"negative"}}"#.to_owned(),
        ),
    ]);
    let calls = transport.calls.clone();
    let composed = compose_with_transport(
        base(&cwd, config),
        transport,
        ComposeOptions {
            env: Some(test_env()),
            ..ComposeOptions::default()
        },
    )
    .await
    .unwrap();
    assert!(!composed.registry.names().contains(&"classify".to_owned()));
    let codemode = composed.registry.get("codemode").unwrap();
    let output = codemode
        .run(json!({
            "action": "run",
            "code": "return await tools.classify({ state: 'I love it', questions: { mood: { type: 'noul', noul: 0.9 } } });",
        }))
        .await
        .unwrap();
    let reply: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(reply["ok"], json!(true), "{reply}");
    let inner: Value = serde_json::from_str(reply["output"].as_str().unwrap()).unwrap();
    assert_eq!(inner["model"], json!("decision-1"));
    assert_eq!(inner["answers"]["mood"], json!("positive"));
    {
        let guard = calls.lock().unwrap();
        assert_eq!(guard.len(), 1);
        assert!(guard[0].0.ends_with("/v1/systemone"), "url: {}", guard[0].0);
        assert_eq!(guard[0].1["model"], json!("decision-1"));
        assert_eq!(guard[0].1["state"], json!("I love it"));
    }

    fs::write(
        cwd.join("kou.config.json"),
        r#"{"decisionModel":{"provider":"openai","model":"decision-2"}}"#,
    )
    .unwrap();
    let output = codemode
        .run(json!({
            "action": "run",
            "code": "return await tools.classify({ state: 'I hate it', questions: { mood: { type: 'noul', noul: 0.9 } } });",
        }))
        .await
        .unwrap();
    let reply: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(reply["ok"], json!(true), "{reply}");
    let inner: Value = serde_json::from_str(reply["output"].as_str().unwrap()).unwrap();
    assert_eq!(inner["model"], json!("decision-2"));
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].1["model"], json!("decision-2"));
}

#[tokio::test]
async fn resume_voice_uploads_dispatches_pending_audio_to_a_turn() {
    let dir = TempDir::new().unwrap();
    let data_dir = dir.path().join("data");
    fs::create_dir_all(voice_upload_dir(&data_dir)).unwrap();
    fs::create_dir_all(data_dir.join("inbox")).unwrap();
    let upload_id = "0123456789abcdef0123456789abcdef";
    let audio = voice_upload_path(&data_dir, upload_id, "note.m4a");
    if let Some(parent) = audio.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&audio, [1u8, 2, 3]).unwrap();
    let metadata = VoiceUploadMetadata {
        name: "note.m4a".to_owned(),
        caption: "listen".to_owned(),
        attachments: None,
        reply_to: None,
        todo: None,
        session_id: Some("kou".to_owned()),
    };
    fs::write(
        voice_upload_dir(&data_dir).join(format!("{upload_id}.json")),
        serde_json::to_string(&metadata).unwrap(),
    )
    .unwrap();
    assert!(voice_upload_path(&data_dir, upload_id, "note.m4a").exists());

    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::open(open_db(&data_dir).unwrap()));
    sessions.ensure_sessions().unwrap();
    let state = gateway_state(&data_dir, Vec::new(), events.clone(), sessions.clone());
    kou::gateway::push::voice_uploads::resume_voice_uploads(&state);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let listed = events.since(0, 50).unwrap();
        if let Some(PushEvent::User(user)) = listed
            .into_iter()
            .find(|event| matches!(event, PushEvent::User(_)))
        {
            assert!(user.text.contains("[audio") && user.text.contains("listen"));
            assert_eq!(user.upload_id.as_deref(), Some(upload_id));
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "pending upload was not resumed"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let transcript = sessions.load_transcript("kou").unwrap();
    assert!(
        transcript
            .iter()
            .any(|message| message.role == TranscriptRole::User)
    );
}
