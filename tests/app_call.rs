//! Live call integration: agent turns, cancellation, gateway persistence and voice adapters.
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::future::Future;
use std::sync::{Arc, Mutex};

use kou::app::{ComposeOptions, bootstrap_app_with, compose_with_transport};
use kou::config::Config;
use kou::gateway::call::call_mode::CallCut;
use kou::gateway::call::channel::{Speech, VoiceChannel};
use kou::gateway::call::live_audio::wav;
use kou::gateway::call::routes::configure_invites;
use kou::gateway::call::{CallAbort, CallSummary, CallTurnRequest, ReplySink};
use kou::gateway::devices::{DeviceStore, StoreTokens};
use kou::gateway::event_store::EventStore;
use kou::gateway::router::GatewayState;
use kou::gateway::turn::{TurnRequest, TurnRunner};
use kou::gateway::{CallRegistry, TicketStore};
use kou::llm::stream::{Transport, TransportResponse, TransportStreamResponse};
use kou::session::{SessionStore, TranscriptRole};
use kou::tools::PermissionMode;
use kou_protocol::common::CallEnding;
use kou_protocol::events::push::CallAudio;
use kou_protocol::{CallTurn, PushEvent};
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
struct Hanging;

impl Transport for Hanging {
    async fn post(
        &self,
        _url: &str,
        _headers: BTreeMap<String, String>,
        _body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        Ok(TransportResponse {
            status: 200,
            body: String::new(),
        })
    }

    fn post_stream<'a>(
        &'a self,
        _url: &'a str,
        _headers: BTreeMap<String, String>,
        _body: Vec<u8>,
        _on_chunk: &'a mut (dyn FnMut(&str) + Send),
    ) -> impl Future<Output = Result<TransportStreamResponse, String>> + Send {
        std::future::pending()
    }
}

fn sse_text(text: &str) -> String {
    format!(
        "data: {{\"choices\":[{{\"delta\":{{\"content\":{}}}}}]}}\n\ndata: [DONE]\n\n",
        serde_json::to_string(text).unwrap()
    )
}

/// The model writes the answer and delivers it, as every turn must end.
fn sse_answer(text: &str) -> String {
    let content = serde_json::to_string(text).unwrap();
    let send = json!({"kind": "message", "text": text}).to_string();
    sse_tool_call("call_send", "send_message", &send).replacen(
        "\"delta\":{",
        &format!("\"delta\":{{\"content\":{content},"),
        1,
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

fn workspace(dir: &TempDir) -> (std::path::PathBuf, Config) {
    let cwd = dir.path().join("project");
    fs::create_dir_all(&cwd).unwrap();
    (cwd, configured())
}

#[derive(Default)]
struct Sink {
    messages: Mutex<Vec<String>>,
    tools: Mutex<Vec<(String, String)>>,
}

impl ReplySink for Sink {
    fn message(&self, text: &str) {
        self.messages.lock().unwrap().push(text.to_owned());
    }

    fn tool(&self, tool: &str, detail: &str) {
        self.tools
            .lock()
            .unwrap()
            .push((tool.to_owned(), detail.to_owned()));
    }
}

fn gateway_state(
    data_dir: &std::path::Path,
    sessions: Arc<SessionStore>,
    events: Arc<EventStore>,
    pipeline: kou::gateway::call::LiveCallPipeline,
) -> Arc<GatewayState> {
    let devices = Arc::new(DeviceStore::in_memory().unwrap());
    let now = kou::gateway::devices::now_ms();
    let code = devices.new_pair_code(now).unwrap();
    devices.redeem(&code, "Phone", None, now, 10).unwrap();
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
        call_pipeline: Arc::new(pipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

#[tokio::test]
async fn call_responder_runs_the_agent_turn_and_persists_in_the_call_chat_session() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let note = cwd.join("note.txt");
    fs::write(&note, "the secret word is pineapple").unwrap();
    let args = json!({"path": note.display().to_string()}).to_string();
    let transport = Scripted::new(vec![
        (200, sse_tool_call("call_1", "read", &args)),
        (200, sse_answer("Listo desde la llamada.")),
    ]);
    let requests = transport.requests.clone();
    let base = Arc::new(bootstrap_app_with(&cwd, config, &BTreeMap::new()).unwrap());
    let data_dir = base.data_dir.clone();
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
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let custom = sessions.create_session("Call chat").unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let pipeline = composed.call_pipeline(data_dir.clone());
    let responder = pipeline.options().responder.clone();
    let state = gateway_state(&data_dir, sessions.clone(), events.clone(), pipeline);
    composed.bind_gateway(&state);

    let sink = Arc::new(Sink::default());
    let request = CallTurnRequest {
        text: "léeme el archivo".to_owned(),
        call_id: "call-test".to_owned(),
        session_id: Some("other-chat".to_owned()),
        chat_session_id: Some(custom.id.clone()),
        note: false,
        abort: CallAbort::new(),
        voice: None,
    };
    let text = responder.respond(request, sink.clone()).await.unwrap();
    assert_eq!(text, "Listo desde la llamada.");
    assert!(
        sink.messages
            .lock()
            .unwrap()
            .iter()
            .any(|delta| delta.contains("Listo desde la llamada."))
    );
    assert!(
        sink.tools
            .lock()
            .unwrap()
            .iter()
            .any(|(tool, detail)| tool == "read" && detail == "note.txt")
    );
    let transcript = sessions.load_transcript(&custom.id).unwrap();
    let names: Vec<(TranscriptRole, Option<String>, String)> = transcript
        .iter()
        .map(|row| (row.role, row.name.clone(), row.content.clone()))
        .collect();
    assert_eq!(transcript[0].name.as_deref(), Some("call"));
    assert!(transcript[0].content.starts_with("[Kou's note"));
    assert_eq!(transcript[1].name.as_deref(), Some("voice"));
    assert_eq!(transcript[1].content, "léeme el archivo");
    assert!(
        transcript
            .iter()
            .any(|row| row.role == TranscriptRole::Assistant
                && row.content.contains("Listo desde la llamada.")),
        "{names:?}"
    );
    assert!(
        transcript.iter().all(|row| row.role == TranscriptRole::User
            || row.role == TranscriptRole::Tool
            || row.role == TranscriptRole::Assistant),
        "{names:?}"
    );
    assert!(
        sessions
            .load_transcript("other-chat")
            .map(|rows| rows.is_empty())
            .unwrap_or(true)
    );
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let first = requests[0]["messages"].as_array().unwrap();
    assert!(first.iter().all(
        |message| !message["content"].as_str().unwrap_or("").contains("[Sun ")
            && !message["content"].as_str().unwrap_or("").contains("[Mon ")
            && !message["content"].as_str().unwrap_or("").contains("[Tue ")
    ));
}

#[tokio::test]
async fn call_abort_cancels_the_running_turn() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = Arc::new(bootstrap_app_with(&cwd, config, &BTreeMap::new()).unwrap());
    let data_dir = base.data_dir.clone();
    let composed = compose_with_transport(
        base,
        Hanging,
        ComposeOptions {
            env: Some(test_env()),
            ..ComposeOptions::default()
        },
    )
    .await
    .unwrap();
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let events = Arc::new(EventStore::in_memory().unwrap());
    let pipeline = composed.call_pipeline(data_dir.clone());
    let responder = pipeline.options().responder.clone();
    let state = gateway_state(&data_dir, sessions, events, pipeline);
    composed.bind_gateway(&state);

    let abort = CallAbort::new();
    let sink = Arc::new(Sink::default());
    let request = CallTurnRequest {
        text: "espera".to_owned(),
        call_id: "call-abort".to_owned(),
        session_id: Some("kou".to_owned()),
        chat_session_id: Some("kou".to_owned()),
        note: false,
        abort: abort.clone(),
        voice: None,
    };
    let sink_for_turn = sink.clone();
    let handle =
        tokio::spawn(async move { responder.respond(request, sink_for_turn.clone()).await });
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    abort.cancel();
    let result = tokio::time::timeout(std::time::Duration::from_secs(2), handle)
        .await
        .expect("call turn did not cancel")
        .unwrap();
    assert!(result.is_err());
    assert!(sink.messages.lock().unwrap().is_empty());
}

#[tokio::test]
async fn call_pipeline_adapters_fail_cleanly_without_models_and_persist_summary() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = Arc::new(bootstrap_app_with(&cwd, config, &BTreeMap::new()).unwrap());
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
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let events = Arc::new(EventStore::in_memory().unwrap());
    let pipeline = composed.call_pipeline(data_dir.clone());
    let on_call = pipeline.options().on_call.clone().unwrap();
    let services = kou::gateway::call::CallPipeline::services(&pipeline).unwrap();
    let audio = wav(&vec![0u8; 3200]);
    let transcribe_error = services
        .transcriber
        .transcribe(audio, "voice.wav".to_owned())
        .await
        .unwrap_err();
    assert!(
        transcribe_error.to_lowercase().contains("not configured")
            || transcribe_error.to_lowercase().contains("transcription"),
        "unexpected transcriber error: {transcribe_error}"
    );
    let speaker_error = services.speaker.speak("hola".to_owned()).await.unwrap_err();
    assert!(
        speaker_error.to_lowercase().contains("voice"),
        "unexpected speaker error: {speaker_error}"
    );
    let state = gateway_state(&data_dir, sessions, events.clone(), pipeline);
    composed.bind_gateway(&state);
    on_call(CallSummary {
        id: "call-summary".to_owned(),
        started_at: 1_000,
        ended_at: 3_600,
        turns: vec![CallTurn::Said {
            role: kou_protocol::common::SaidRole::User,
            text: "hola".to_owned(),
            at: 1_500,
        }],
        ending: CallEnding::Hangup,
        audio: Some("ready".to_owned()),
        chat_session_id: Some("kou".to_owned()),
        initiator: "user".to_owned(),
    });
    let saved = events
        .since(0, 10)
        .unwrap()
        .into_iter()
        .find_map(|event| match event {
            PushEvent::Call(call) => Some(call),
            _ => None,
        })
        .expect("call summary event was not recorded");
    assert_eq!(saved.session_id.as_deref(), Some("kou"));
    assert_eq!(saved.call_id.as_deref(), Some("call-summary"));
    assert_eq!(saved.audio, Some(CallAudio::Ready));
    assert_eq!(saved.ending, Some(CallEnding::Hangup));
    assert_eq!(saved.duration_seconds, 3);
    assert_eq!(saved.started_at, Some(1_000));
    assert_eq!(saved.turns.len(), 1);
}

#[tokio::test]
async fn call_responder_delivers_send_message_bubbles_as_spoken_replies() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let send_args = json!({
        "kind": "message",
        "bubbles": [{"text": "Hola."}, {"text": "¿Me oyes?"}]
    })
    .to_string();
    let transport = Scripted::new(vec![(
        200,
        sse_tool_call("send_1", "send_message", &send_args),
    )]);
    let base = Arc::new(bootstrap_app_with(&cwd, config, &BTreeMap::new()).unwrap());
    let data_dir = base.data_dir.clone();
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
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let events = Arc::new(EventStore::in_memory().unwrap());
    let pipeline = composed.call_pipeline(data_dir.clone());
    let responder = pipeline.options().responder.clone();
    let state = gateway_state(&data_dir, sessions.clone(), events.clone(), pipeline);
    composed.bind_gateway(&state);
    let sink = Arc::new(Sink::default());
    let text = responder
        .respond(
            CallTurnRequest {
                text: "salúdame".to_owned(),
                call_id: "call-send".to_owned(),
                session_id: Some("kou".to_owned()),
                chat_session_id: Some("kou".to_owned()),
                note: false,
                abort: CallAbort::new(),
                voice: None,
            },
            sink.clone(),
        )
        .await
        .unwrap();
    assert_eq!(text, "Hola.\n¿Me oyes?");
    assert_eq!(
        *sink.messages.lock().unwrap(),
        vec!["Hola.".to_owned(), "¿Me oyes?".to_owned()]
    );
    assert!(
        !events
            .since(0, 20)
            .unwrap()
            .iter()
            .any(|event| matches!(event, PushEvent::Message(_))),
        "spoken bubbles stay out of the chat thread"
    );
    let transcript = sessions.load_transcript("kou").unwrap();
    assert_eq!(
        transcript
            .iter()
            .filter(|row| row.role == TranscriptRole::User)
            .map(|row| row.name.as_deref())
            .collect::<Vec<_>>(),
        vec![Some("call"), Some("voice")]
    );
    assert_eq!(transcript.last().unwrap().role, TranscriptRole::Tool);
}

#[tokio::test]
async fn live_settings_apply_reloads_the_turn_policy() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = Arc::new(bootstrap_app_with(&cwd, config, &BTreeMap::new()).unwrap());
    let telemetry = base.telemetry.clone();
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
    assert_eq!(
        composed
            .engine
            .policy_snapshot()
            .check("bash", Some(&json!({"command": "echo hi"})))
            .mode,
        PermissionMode::Auto
    );
    fs::write(
        cwd.join("kou.config.json"),
        json!({"permissions": {"tools": {"bash": "deny"}}}).to_string(),
    )
    .unwrap();
    composed
        .live
        .apply_patch(&json!({"compactionThreshold": 0.5}), telemetry)
        .unwrap();
    assert_eq!(
        composed
            .engine
            .policy_snapshot()
            .check("bash", Some(&json!({"command": "echo hi"})))
            .mode,
        PermissionMode::Blocked
    );
    assert!(
        composed
            .engine
            .active_registry()
            .names()
            .iter()
            .any(|name| name == "bash")
    );
    // Explicit runtime reload keeps the same shared policy path.
    fs::write(cwd.join("kou.config.json"), "{}").unwrap();
    TurnRunner::reload(composed.engine.as_ref());
    assert_eq!(
        composed
            .engine
            .policy_snapshot()
            .check("bash", Some(&json!({"command": "echo hi"})))
            .mode,
        PermissionMode::Auto
    );
}

#[tokio::test]
async fn a_call_cut_by_a_crash_returns_to_the_history_once() {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    let base = Arc::new(bootstrap_app_with(&cwd, config, &BTreeMap::new()).unwrap());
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
    let started = kou::gateway::devices::now_ms() - 60_000;
    let call_id = "11111111-2222-4333-8444-555555555555";
    let mut recording =
        kou::gateway::call::Recording::new(&data_dir, call_id, started, "user", None).unwrap();
    recording.mic(&vec![1u8; 32_000 * 5], started).unwrap();
    drop(recording);
    let events = Arc::new(EventStore::in_memory().unwrap());
    let pipeline = composed.call_pipeline(data_dir.clone());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let state = gateway_state(&data_dir, sessions, events.clone(), pipeline);
    composed.bind_gateway(&state);

    composed.restore_calls().await;
    composed.restore_calls().await;
    let calls: Vec<_> = events
        .since(0, 10)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::Call(call) => Some(call),
            _ => None,
        })
        .collect();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].call_id.as_deref(), Some(call_id));
    assert_eq!(calls[0].ending, Some(CallEnding::Interrupted));
    assert_eq!(calls[0].audio, Some(CallAudio::Ready));
    assert_eq!(calls[0].duration_seconds, 5);
}

struct Phone {
    _dir: TempDir,
    _app: kou::app::ComposedRuntime<Scripted>,
    sessions: Arc<SessionStore>,
    state: Arc<GatewayState>,
    responder: Arc<dyn kou::gateway::call::CallResponder>,
    requests: Arc<Mutex<Vec<Value>>>,
}

async fn phone(answers: Vec<(u16, String)>) -> Phone {
    let dir = TempDir::new().unwrap();
    let (cwd, config) = workspace(&dir);
    fs::write(cwd.join("note.txt"), "the secret word is pineapple").unwrap();
    let transport = Scripted::new(answers);
    let requests = transport.requests.clone();
    let base = Arc::new(bootstrap_app_with(&cwd, config, &BTreeMap::new()).unwrap());
    let data_dir = base.data_dir.clone();
    let app = compose_with_transport(
        base,
        transport,
        ComposeOptions {
            env: Some(test_env()),
            ..ComposeOptions::default()
        },
    )
    .await
    .unwrap();
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let pipeline = app.call_pipeline(data_dir.clone());
    let responder = pipeline.options().responder.clone();
    let state = gateway_state(&data_dir, sessions.clone(), events, pipeline);
    app.bind_gateway(&state);
    configure_invites(&state);
    Phone {
        _dir: dir,
        _app: app,
        sessions,
        state,
        responder,
        requests,
    }
}

fn request(text: &str, voice: Arc<VoiceChannel>) -> CallTurnRequest {
    CallTurnRequest {
        text: text.to_owned(),
        call_id: "call-run".to_owned(),
        session_id: Some("kou".to_owned()),
        chat_session_id: Some("kou".to_owned()),
        note: false,
        abort: CallAbort::new(),
        voice: Some(voice),
    }
}

async fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..500 {
        if done() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

fn person_rows(sessions: &SessionStore) -> Vec<(String, String)> {
    sessions
        .load_transcript("kou")
        .unwrap()
        .into_iter()
        .filter(|row| row.role == TranscriptRole::User)
        .map(|row| (row.name.unwrap_or_default(), row.content))
        .collect()
}

#[tokio::test]
async fn a_whole_call_is_one_run_that_is_told_once_when_it_starts_and_once_when_it_ends() {
    let phone = phone(vec![
        (200, sse_answer("Dime.")),
        (200, sse_answer("Reservado.")),
        (200, sse_answer("Queda hecho.")),
    ])
    .await;
    let voice = VoiceChannel::from_user();
    let sink = Arc::new(Sink::default());
    phone
        .responder
        .respond(request("hola", voice.clone()), sink.clone())
        .await
        .unwrap();
    assert_eq!(*sink.messages.lock().unwrap(), ["Dime."]);
    assert!(voice.live(), "the run waits for the next words");

    voice
        .receive(Speech {
            text: "reserva la mesa".to_owned(),
            note: false,
            call_id: "call-run".to_owned(),
            abort: CallAbort::new(),
            sink: sink.clone(),
        })
        .await
        .unwrap();
    assert_eq!(*sink.messages.lock().unwrap(), ["Dime.", "Reservado."]);

    voice.close("hangup", &CallCut::default());
    until("the turn after the call", || {
        phone.requests.lock().unwrap().len() == 3
    })
    .await;
    let rows = person_rows(&phone.sessions);
    let names: Vec<&str> = rows.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["call", "voice", "voice", "call"], "{rows:?}");
    assert!(rows[0].1.contains("live voice call"));
    assert!(
        rows[3]
            .1
            .contains("The call has ended. The person hung up.")
    );
    assert_eq!(
        *sink.messages.lock().unwrap(),
        ["Dime.", "Reservado."],
        "nothing is spoken after hanging up"
    );
}

#[tokio::test]
async fn hanging_up_lets_the_work_finish() {
    let read = json!({"path": "note.txt"}).to_string();
    let phone = phone(vec![
        (200, sse_tool_call("call_1", "wait_here", "{}")),
        (200, sse_tool_call("call_2", "read", &read)),
        (200, sse_answer("La palabra es pineapple.")),
    ])
    .await;
    let voice = VoiceChannel::from_user();
    let sink = Arc::new(Sink::default());
    let call = phone
        .responder
        .respond(request("busca la palabra", voice.clone()), sink.clone());
    voice.close("hangup", &CallCut::default());
    call.await.unwrap();
    until("the work after hanging up", || {
        phone.requests.lock().unwrap().len() == 3
    })
    .await;
    let rows = person_rows(&phone.sessions);
    assert!(
        rows.last().unwrap().1.contains("The call has ended"),
        "{rows:?}"
    );
    assert!(sink.messages.lock().unwrap().is_empty());
}

async fn answer(phone: &Phone) -> kou::gateway::call::InviteIdentity {
    let ringing = || {
        let events = phone.state.events.as_ref().unwrap().since(0, 50).unwrap();
        events.into_iter().find_map(|event| match event {
            PushEvent::CallRequest(request) => Some(request.call_id),
            _ => None,
        })
    };
    until("the phone to ring", || ringing().is_some()).await;
    let invites = phone.state.calls.invites();
    invites.take(&ringing().unwrap()).unwrap()
}

#[tokio::test]
async fn a_routine_that_calls_keeps_its_run_and_leaves_the_result_in_the_chat() {
    let ask = json!({"reason": "The backup failed"}).to_string();
    let log = json!({"action": "log", "name": "backup", "status": "success",
        "message": "They want it tonight"})
    .to_string();
    let phone = phone(vec![
        (200, sse_tool_call("call_1", "call", &ask)),
        (200, sse_answer("La copia falló.")),
        (200, sse_tool_call("call_2", "routine", &log)),
        (200, sse_answer("Queda para esta noche.")),
    ])
    .await;
    let job = kou::routine::RoutineJob {
        name: "backup".to_owned(),
        ..kou::routine::default_dreaming_record("2026-01-01T00:00:00.000Z")
    };
    let mut session = kou::routine::sessions::begin_routine_session(
        &phone._app.routine.agent.data_dir,
        "backup",
        None,
        "schedule",
        None,
    )
    .unwrap();
    session.user_message = Some("Check the backup".to_owned());
    let (session, report) = kou::routine::sessions::lend_session(&session);
    let opts = kou::routine::RoutineExecuteOptions {
        session: Some(session),
        report: Some(report),
        ..Default::default()
    };
    let run = phone._app.routine.agent.executor()(job, "Check the backup".to_owned(), opts);
    let run = tokio::spawn(run);
    let invite = answer(&phone).await;
    assert_eq!(invite.initiator_kind, "routine");
    let voice = invite.owner.expect("the routine owns the call");
    let sink = Arc::new(Sink::default());
    voice
        .receive(Speech {
            text: "[Call answered. Speak first.]".to_owned(),
            note: true,
            call_id: invite.id.clone(),
            abort: CallAbort::new(),
            sink: sink.clone(),
        })
        .await
        .unwrap();
    assert_eq!(*sink.messages.lock().unwrap(), ["La copia falló."]);
    voice.close("hangup", &CallCut::default());
    assert_eq!(run.await.unwrap().unwrap(), "Queda para esta noche.");
    let last = phone.requests.lock().unwrap().last().unwrap()["messages"].to_string();
    assert!(last.contains("La copia falló."), "{last}");
    assert!(last.contains("The call has ended"), "{last}");
}

#[tokio::test]
async fn a_call_placed_by_a_run_goes_on_in_that_same_run() {
    let ask = json!({"reason": "The table is free"}).to_string();
    let phone = phone(vec![
        (200, sse_tool_call("call_1", "call", &ask)),
        (200, sse_answer("La mesa está libre.")),
        (200, sse_answer("Reservada.")),
        (200, sse_answer("Hecho.")),
    ])
    .await;
    let chat = {
        let (state, runner) = (phone.state.clone(), phone._app.turn_runner().clone());
        let turn = TurnRequest {
            session_id: "kou".to_owned(),
            text: "avísame por teléfono".to_owned(),
            user_message_id: 0,
            reply_to: None,
            todo: None,
            retry: false,
            name: None,
            resume: None,
            voice: None,
            events: state.events.clone().unwrap(),
            sessions: phone.sessions.clone(),
        };
        tokio::spawn(async move {
            let turns = state.push_runtime().turns().clone();
            turns.schedule(state, runner, turn).await
        })
    };
    let invite = answer(&phone).await;
    let voice = invite.owner.expect("the run that called owns the call");
    let sink = Arc::new(Sink::default());
    let speech = |text: &str, note| Speech {
        text: text.to_owned(),
        note,
        call_id: invite.id.clone(),
        abort: CallAbort::new(),
        sink: sink.clone(),
    };
    voice
        .receive(speech("[Call answered. Speak first.]", true))
        .await
        .unwrap();
    assert_eq!(*sink.messages.lock().unwrap(), ["La mesa está libre."]);
    let answered = phone.requests.lock().unwrap()[1].to_string();
    assert!(answered.contains("Speak first now"), "{answered}");

    voice.receive(speech("resérvala", false)).await.unwrap();
    assert_eq!(
        *sink.messages.lock().unwrap(),
        ["La mesa está libre.", "Reservada."]
    );
    voice.close("hangup", &CallCut::default());
    chat.await.unwrap().unwrap();
    let rows = person_rows(&phone.sessions);
    assert!(rows.iter().any(|row| row.1 == "resérvala"), "{rows:?}");
    assert!(
        rows.last().unwrap().1.contains("The call has ended"),
        "{rows:?}"
    );
}
