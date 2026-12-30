// Approval recovery with the composed app runtime: persisted approvals re-run real tools
// through the gateway, in-process approvals keep working, and gated approvals save recovery.
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use kou::app::{
    ComposeOptions, EnvLookup, bootstrap_app_with, compose_with_transport,
    turn::{TurnCancelKind, TurnCancellation},
};
use kou::config::Config;
use kou::gateway::devices::{DeviceStore, StoreTokens, now_ms};
use kou::gateway::event_store::EventStore;
use kou::gateway::push::approvals::{ApprovalOutcome, finish};
use kou::gateway::push::recovery::forget_approval_recovery;
use kou::gateway::router::GatewayState;
use kou::gateway::turn::{TurnRequest, TurnRunner};
use kou::gateway::{CallRegistry, DefaultCallPipeline, PairOutcome, TicketStore};
use kou::llm::stream::{Transport, TransportResponse};
use kou::session::{LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole};
use kou::tools::context::approval_context;
use kou::tools::{
    ActionRule, GateContext, Policy, PolicyOptions, RunScope, SavedToolCall, ToolRule,
    with_run_scope,
};
use kou_protocol::{ApprovalDoneEvent, ApprovalEvent, ApprovalSide, PushEvent};
use serde_json::{Value, json};
use tempfile::TempDir;

#[path = "gateway_support.rs"]
mod support;
use support::{RecordingRunner, call, until};

#[derive(Clone)]
struct Scripted {
    answers: Arc<Mutex<VecDeque<(u16, String)>>>,
}

impl Scripted {
    fn new(answers: Vec<(u16, String)>) -> Self {
        Scripted {
            answers: Arc::new(Mutex::new(answers.into())),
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
        let _ = body;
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

fn test_env() -> EnvLookup {
    Arc::new(|name| (name == "OPENAI_API_KEY").then(|| "sk-test".to_owned()))
}

fn workspace(dir: &TempDir) -> std::path::PathBuf {
    let cwd = dir.path().join("project");
    fs::create_dir_all(&cwd).unwrap();
    cwd
}

fn base(cwd: &std::path::Path, config: Config) -> Arc<kou::app::AppBase> {
    Arc::new(bootstrap_app_with(cwd, config, &BTreeMap::new()).unwrap())
}

fn paired_state(
    data_dir: std::path::PathBuf,
    sessions: Arc<SessionStore>,
    events: Arc<EventStore>,
    runner: Option<Arc<dyn TurnRunner>>,
) -> (Arc<GatewayState>, String) {
    let devices = Arc::new(DeviceStore::in_memory().unwrap());
    let now = now_ms();
    let code = devices.new_pair_code(now).unwrap();
    let PairOutcome::Paired(paired) = devices
        .redeem(&code, "Phone", None, now, kou::gateway::MAX_DEVICES)
        .unwrap()
    else {
        panic!("expected a paired device")
    };
    let state = Arc::new(GatewayState {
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
        turn_runner: runner,
        data_dir: Some(data_dir),
        cwd: None,
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    });
    (state, paired.token)
}

fn approval_event(
    request_id: &str,
    tool: &str,
    args: Value,
    recovery: Value,
    expires_at: i64,
) -> ApprovalEvent {
    serde_json::from_value(json!({
        "id": 0,
        "at": now_ms() - 1_000,
        "sessionId": LEGACY_SESSION_ID,
        "requestId": request_id,
        "text": format!("{tool}: run"),
        "options": [],
        "expiresAt": expires_at,
        "tool": tool,
        "args": args,
        "recovery": recovery,
    }))
    .unwrap()
}

fn done(events: &EventStore, request_id: &str) -> Option<ApprovalDoneEvent> {
    events
        .since(0, 200)
        .unwrap()
        .into_iter()
        .find_map(|event| match event {
            PushEvent::ApprovalDone(done) if done.request_id == request_id => Some(done),
            _ => None,
        })
}

struct SendRecoveryOutcome {
    state: Arc<GatewayState>,
    token: String,
    events: Arc<EventStore>,
    sessions: Arc<SessionStore>,
    runner: Arc<RecordingRunner>,
    approval: ApprovalEvent,
}

async fn ask_send_message_across_restart(
    dir: &TempDir,
    args: Value,
    side: &str,
) -> SendRecoveryOutcome {
    let cwd = workspace(dir);
    let mut config = configured();
    config
        .permissions
        .tools
        .insert("send_message".to_owned(), json!("ask"));
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let transport = Scripted::new(vec![(
        200,
        sse_tool_call("call_send", "send_message", &args.to_string()),
    )]);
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
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let (first_state, _) = paired_state(data_dir.clone(), sessions.clone(), events.clone(), None);
    composed.bind_gateway(&first_state);
    sessions
        .append_messages(
            LEGACY_SESSION_ID,
            &[TranscriptMessage::new(TranscriptRole::User, "send it")],
        )
        .unwrap();
    let turn = TurnRequest {
        session_id: LEGACY_SESSION_ID.to_owned(),
        text: "send it".to_owned(),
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
    let engine = composed.engine.clone();
    let running =
        tokio::spawn(async move { engine.run_turn(turn, TurnCancellation::new(), None).await });
    let approval = loop {
        if let Some(PushEvent::Approval(approval)) = events
            .since(0, 50)
            .unwrap()
            .into_iter()
            .find(|event| matches!(event, PushEvent::Approval(_)))
        {
            break approval;
        }
        assert!(
            !running.is_finished(),
            "turn finished without asking approval"
        );
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    };
    running.abort();
    let _ = running.await;

    let runner = RecordingRunner::new();
    let (state, token) = paired_state(
        data_dir,
        sessions.clone(),
        events.clone(),
        Some(runner.clone()),
    );
    composed.bind_gateway(&state);
    let (status, _) = call(state.clone(), "GET", "/health", Some(&token), "").await;
    assert_eq!(status, StatusCode::OK);
    let body = json!({"requestId": approval.request_id, "side": side}).to_string();
    let (status, accepted) = call(state.clone(), "POST", "/answer", Some(&token), &body).await;
    assert_eq!((status, accepted), (StatusCode::OK, json!({"ok": true})));
    if side == "once" {
        until(|| !runner.texts().is_empty()).await;
    } else {
        until(|| {
            sessions
                .load_transcript(LEGACY_SESSION_ID)
                .unwrap()
                .iter()
                .any(|row| row.role == TranscriptRole::Tool)
        })
        .await;
    }
    SendRecoveryOutcome {
        state,
        token,
        events,
        sessions,
        runner,
        approval,
    }
}

fn message_events(events: &EventStore) -> Vec<kou_protocol::PushMessageEvent> {
    events
        .since(0, 200)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::Message(message) => Some(message),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn send_message_approval_recovers_across_restart_and_delivers() {
    let dir = TempDir::new().unwrap();
    let args = json!({"kind": "message", "text": "Approved across restart"});
    let out = ask_send_message_across_restart(&dir, args.clone(), "once").await;
    assert_eq!(out.approval.tool.as_deref(), Some("send_message"));
    let recovery = out.approval.recovery.as_ref().expect("recovery payload");
    assert_eq!(recovery["call"]["name"], "send_message");
    assert_eq!(recovery["call"]["input"], args);
    assert_eq!(recovery["sessionId"], LEGACY_SESSION_ID);
    assert!(
        recovery["context"]
            .as_str()
            .is_some_and(|hash| hash.len() == 64)
    );
    let body = json!({"requestId": out.approval.request_id, "side": "once"}).to_string();
    let (status, _) = call(
        out.state.clone(),
        "POST",
        "/answer",
        Some(&out.token),
        &body,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let messages = message_events(&out.events);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "Approved across restart");
    assert_eq!(messages[0].session_id.as_deref(), Some(LEGACY_SESSION_ID));
    assert!(
        out.runner
            .texts()
            .iter()
            .any(|text| text.starts_with(&format!(
                "The result of the approved tool call {}",
                out.approval.request_id
            )))
    );
    let transcript = out.sessions.load_transcript(LEGACY_SESSION_ID).unwrap();
    assert!(transcript.iter().any(|row| {
        row.role == TranscriptRole::Tool && row.content.contains("\"delivered\":true")
    }));
    assert!(transcript.iter().any(|row| {
        row.role == TranscriptRole::User && row.name.as_deref() == Some("approval")
    }));
}

#[tokio::test]
async fn denied_send_message_recovery_does_not_deliver() {
    let dir = TempDir::new().unwrap();
    let args = json!({"kind": "message", "text": "Denied message"});
    let out = ask_send_message_across_restart(&dir, args, "no").await;
    assert!(
        message_events(&out.events)
            .iter()
            .all(|message| message.text != "Denied message")
    );
    assert!(out.runner.texts().is_empty());
    let transcript = out.sessions.load_transcript(LEGACY_SESSION_ID).unwrap();
    assert!(
        transcript
            .iter()
            .any(|row| row.role == TranscriptRole::Tool && row.content.contains("approval denied"))
    );
    let finished = done(&out.events, &out.approval.request_id).expect("approval-done");
    assert_eq!(finished.side, ApprovalSide::No);
}

#[tokio::test]
async fn restored_approval_runs_the_composed_tool_and_continues_the_turn() {
    let dir = TempDir::new().unwrap();
    let cwd = workspace(&dir);
    let base = base(&cwd, configured());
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
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let runner = RecordingRunner::new();
    let (state, token) = paired_state(
        data_dir.clone(),
        sessions.clone(),
        events.clone(),
        Some(runner.clone()),
    );
    composed.bind_gateway(&state);

    let target = cwd.join("recovered-note.txt");
    let args = json!({
        "path": target.display().to_string(),
        "content": "written after restart",
    });
    let recovery = json!({
        "call": {"name": "write", "input": args.clone()},
        "sessionId": LEGACY_SESSION_ID,
        "context": approval_context(&GateContext::new(&data_dir, Policy::default())),
    });
    events
        .append_new(PushEvent::Approval(approval_event(
            "req-restored",
            "write",
            args,
            recovery,
            now_ms() + 60_000,
        )))
        .unwrap();

    let (status, history) = call(state.clone(), "GET", "/history", Some(&token), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(history["approvals"][0]["requestId"], "req-restored");
    assert!(history["approvals"][0].get("recovery").is_none());
    let body = json!({"requestId": "req-restored", "side": "once"}).to_string();
    let (status, accepted) = call(state.clone(), "POST", "/answer", Some(&token), &body).await;
    assert_eq!((status, accepted), (StatusCode::OK, json!({"ok": true})));

    until(|| target.exists()).await;
    assert!(
        fs::read_to_string(&target)
            .unwrap()
            .contains("written after restart")
    );
    until(|| !runner.texts().is_empty()).await;
    assert!(runner.texts()[0].starts_with("The result of the approved tool call req-restored"));
    let transcript = sessions.load_transcript(LEGACY_SESSION_ID).unwrap();
    assert!(transcript.iter().any(|row| {
        row.role == TranscriptRole::Tool && row.content.contains("recovered-note.txt")
    }));
    assert!(transcript.iter().any(|row| {
        row.role == TranscriptRole::User && row.name.as_deref() == Some("approval")
    }));
    let finished = done(&events, "req-restored").expect("approval-done");
    assert_eq!(finished.side, ApprovalSide::Once);
}

#[tokio::test]
async fn restored_approval_without_executor_or_known_tool_closes_unavailable() {
    let dir = TempDir::new().unwrap();
    let cwd = workspace(&dir);
    let base = base(&cwd, configured());
    let data_dir = base.data_dir.clone();
    forget_approval_recovery(&data_dir);
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let runner = RecordingRunner::new();
    let (state, token) = paired_state(
        data_dir.clone(),
        sessions.clone(),
        events.clone(),
        Some(runner.clone()),
    );
    let args = json!({"path": "note.txt", "content": "never written"});
    let recovery = json!({
        "call": {"name": "write", "input": args.clone()},
        "sessionId": LEGACY_SESSION_ID,
        "context": "saved-context",
    });
    events
        .append_new(PushEvent::Approval(approval_event(
            "req-no-executor",
            "write",
            args,
            recovery,
            now_ms() + 60_000,
        )))
        .unwrap();
    let (status, _) = call(state.clone(), "GET", "/health", Some(&token), "").await;
    assert_eq!(status, StatusCode::OK);
    let finished = done(&events, "req-no-executor").expect("approval-done");
    assert_eq!(finished.side, ApprovalSide::No);
    assert_eq!(
        finished.reason.as_deref(),
        Some("Approval recovery is unavailable")
    );
    assert!(runner.texts().is_empty());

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
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let (state, token) = paired_state(data_dir, sessions, events.clone(), None);
    composed.bind_gateway(&state);
    let args = json!({});
    let recovery = json!({
        "call": {"name": "missing-tool", "input": args.clone()},
        "sessionId": LEGACY_SESSION_ID,
        "context": "saved-context",
    });
    events
        .append_new(PushEvent::Approval(approval_event(
            "req-missing-tool",
            "missing-tool",
            args,
            recovery,
            now_ms() + 60_000,
        )))
        .unwrap();
    let (status, _) = call(state.clone(), "GET", "/health", Some(&token), "").await;
    assert_eq!(status, StatusCode::OK);
    let finished = done(&events, "req-missing-tool").expect("approval-done");
    assert_eq!(finished.side, ApprovalSide::No);
    assert_eq!(
        finished.reason.as_deref(),
        Some("Tool \"missing-tool\" is no longer available")
    );
}

#[tokio::test]
async fn in_process_approval_runs_the_tool_and_persists_recovery() {
    let dir = TempDir::new().unwrap();
    let cwd = workspace(&dir);
    let mut config = configured();
    config
        .permissions
        .tools
        .insert("write".to_owned(), json!("ask"));
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let target = cwd.join("approved-note.txt");
    let args = json!({
        "path": target.display().to_string(),
        "content": "approved in process",
    });
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_1", "write", &args.to_string())),
        (
            200,
            sse_tool_call(
                "call_send",
                "send_message",
                &json!({"kind": "message", "text": "The note was written."}).to_string(),
            ),
        ),
    ]);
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
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let (state, _) = paired_state(data_dir, sessions.clone(), events.clone(), None);
    composed.binding.bind(&state, None);
    sessions
        .append_messages(
            LEGACY_SESSION_ID,
            &[TranscriptMessage::new(
                TranscriptRole::User,
                "write the note",
            )],
        )
        .unwrap();
    let turn = TurnRequest {
        session_id: LEGACY_SESSION_ID.to_owned(),
        text: "write the note".to_owned(),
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
    let engine = composed.engine.clone();
    let running =
        tokio::spawn(async move { engine.run_turn(turn, TurnCancellation::new(), None).await });
    let approval = loop {
        if let Some(PushEvent::Approval(approval)) = events
            .since(0, 50)
            .unwrap()
            .into_iter()
            .find(|event| matches!(event, PushEvent::Approval(_)))
        {
            break approval;
        }
        assert!(
            !running.is_finished(),
            "turn finished without asking approval"
        );
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    };
    assert_eq!(approval.tool.as_deref(), Some("write"));
    let recovery = approval.recovery.as_ref().expect("recovery payload");
    assert_eq!(recovery["call"]["name"], "write");
    assert_eq!(recovery["call"]["input"], args);
    assert_eq!(recovery["sessionId"], LEGACY_SESSION_ID);
    assert!(
        recovery["context"]
            .as_str()
            .is_some_and(|hash| hash.len() == 64)
    );
    assert!(finish(
        &state,
        &state.push_runtime(),
        &events,
        &approval.request_id,
        ApprovalOutcome::Once,
        false,
        None,
    ));
    let report = tokio::time::timeout(std::time::Duration::from_secs(5), running)
        .await
        .expect("turn did not finish")
        .unwrap()
        .unwrap();
    assert!(events.since(0, 100).unwrap().iter().any(|event| matches!(
        event,
        PushEvent::Message(message) if message.text == "The note was written."
    )));
    assert!(
        fs::read_to_string(&target)
            .unwrap()
            .contains("approved in process")
    );
    drop(report);
}

#[tokio::test]
async fn cancelling_a_turn_closes_its_pending_approval() {
    let dir = TempDir::new().unwrap();
    let cwd = workspace(&dir);
    let mut config = configured();
    config
        .permissions
        .tools
        .insert("write".to_owned(), json!("ask"));
    let base = base(&cwd, config);
    let data_dir = base.data_dir.clone();
    let target = cwd.join("cancelled-note.txt");
    let args = json!({
        "path": target.display().to_string(),
        "content": "never written",
    });
    let transport = Scripted::new(vec![(
        200,
        sse_tool_call("call_1", "write", &args.to_string()),
    )]);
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
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let (state, _) = paired_state(data_dir, sessions.clone(), events.clone(), None);
    composed.binding.bind(&state, None);
    sessions
        .append_messages(
            LEGACY_SESSION_ID,
            &[TranscriptMessage::new(
                TranscriptRole::User,
                "write the note",
            )],
        )
        .unwrap();
    let turn = TurnRequest {
        session_id: LEGACY_SESSION_ID.to_owned(),
        text: "write the note".to_owned(),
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
    let cancel = TurnCancellation::new();
    let cancel_later = cancel.clone();
    let engine = composed.engine.clone();
    let running = tokio::spawn(async move { engine.run_turn(turn, cancel, None).await });
    let approval = loop {
        if let Some(PushEvent::Approval(approval)) = events
            .since(0, 50)
            .unwrap()
            .into_iter()
            .find(|event| matches!(event, PushEvent::Approval(_)))
        {
            break approval;
        }
        assert!(!running.is_finished(), "turn finished before approval");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    };
    cancel_later.cancel_with_kind(
        TurnCancelKind::Superseded,
        "Turn interrupted by a new message",
    );
    let failure = running.await.unwrap().unwrap_err();
    assert!(failure.cancelled);
    let done = done(&events, &approval.request_id).expect("approval closed");
    assert_eq!(done.side, ApprovalSide::No);
    assert!(
        !events
            .pending()
            .unwrap()
            .iter()
            .any(|event| matches!(event, PushEvent::Approval(_))),
        "the cancelled approval is no longer pending"
    );
    assert!(!target.exists());
    assert!(
        events
            .since(0, 50)
            .unwrap()
            .iter()
            .all(|event| !matches!(event, PushEvent::Error(_))),
        "a user interrupt is not a provider error"
    );
}

#[tokio::test]
async fn gated_approval_persists_recovery_with_session_and_context() {
    let dir = TempDir::new().unwrap();
    let cwd = workspace(&dir);
    let base = base(&cwd, configured());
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
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let (state, token) = paired_state(data_dir.clone(), sessions, events.clone(), None);
    composed.binding.bind(&state, None);

    let mut rules = BTreeMap::new();
    rules.insert("write".to_owned(), ToolRule::Whole(ActionRule::Ask));
    let policy = Policy::new(PolicyOptions {
        tool_rules: rules,
        exec_ask: Vec::new(),
        exec_deny: Vec::new(),
    });
    let gate = GateContext::new(data_dir, policy).with_approver(composed.binding.pre_approver());
    let args = json!({"path": "note.txt", "content": "checked"});
    let scope = RunScope {
        session_id: Some(LEGACY_SESSION_ID.to_owned()),
        tool_call: Some(SavedToolCall {
            name: "write".to_owned(),
            input: args.clone(),
        }),
        ..RunScope::default()
    };
    let gate_args = args.clone();
    let running = tokio::spawn(async move {
        with_run_scope(scope, async move {
            kou::tools::authorize("write", &gate, &gate_args)
                .await
                .map_err(|error| error.to_string())
        })
        .await
    });
    let approval = loop {
        if let Some(PushEvent::Approval(approval)) = events
            .since(0, 50)
            .unwrap()
            .into_iter()
            .find(|event| matches!(event, PushEvent::Approval(_)))
        {
            break approval;
        }
        assert!(!running.is_finished(), "authorize finished without asking");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    };
    let recovery = approval.recovery.as_ref().expect("recovery payload");
    assert_eq!(recovery["call"]["name"], "write");
    assert_eq!(recovery["call"]["input"], args);
    assert_eq!(recovery["sessionId"], LEGACY_SESSION_ID);
    assert!(
        recovery["context"]
            .as_str()
            .is_some_and(|hash| hash.len() == 64)
    );
    let body = json!({"requestId": approval.request_id, "side": "once"}).to_string();
    let (status, _) = call(state.clone(), "POST", "/answer", Some(&token), &body).await;
    assert_eq!(status, StatusCode::OK);
    let result = tokio::time::timeout(std::time::Duration::from_secs(5), running)
        .await
        .expect("authorize did not finish")
        .unwrap();
    assert_eq!(result, Ok(()));
}
