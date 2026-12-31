// Chat gateway flow: a message persists the transcript row and event and runs the injected
// turn; history pages the stored events; retry replays one user message; read marks are shared.
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use kou::gateway::devices::StoreTokens;
use kou::gateway::{
    CallRegistry, DefaultCallPipeline, DeviceStore, EventStore, GatewayState, PairOutcome,
    TicketStore, TurnRequest, TurnRunner, build_router,
};
use kou::session::{SessionStore, TranscriptRole};
use kou_protocol::{HistoryMessage, HistoryResponse, PushEvent};
use serde_json::{Value, json};
use tower::ServiceExt;

struct FakeRunner {
    reply: Option<String>,
    calls: Mutex<Vec<TurnRequest>>,
}

impl FakeRunner {
    fn new(reply: Option<&str>) -> Arc<Self> {
        Arc::new(FakeRunner {
            reply: reply.map(str::to_owned),
            calls: Mutex::new(Vec::new()),
        })
    }

    fn calls(&self) -> Vec<TurnRequest> {
        self.calls.lock().unwrap().clone()
    }

    fn count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}

impl TurnRunner for FakeRunner {
    fn run<'a>(&'a self, turn: TurnRequest) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            if let Some(reply) = &self.reply {
                let _ = turn.emit_message(reply.clone());
                let _ = turn.append_assistant(reply);
            }
            self.calls.lock().unwrap().push(turn);
        })
    }
}

struct Rig {
    state: Arc<GatewayState>,
    token: String,
    events: Arc<EventStore>,
    sessions: Arc<SessionStore>,
    runner: Arc<FakeRunner>,
}

fn rig(reply: Option<&str>) -> Rig {
    let devices = Arc::new(DeviceStore::in_memory().unwrap());
    let now = kou::gateway::devices::now_ms();
    let code = devices.new_pair_code(now).unwrap();
    let outcome = devices
        .redeem(&code, "Phone", None, now, kou::gateway::MAX_DEVICES)
        .unwrap();
    let PairOutcome::Paired(paired) = outcome else {
        panic!("expected a paired device")
    };
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let runner = FakeRunner::new(reply);
    let state = Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: None,
        devices: Arc::new(StoreTokens(devices)),
        tickets: TicketStore::default(),
        host_admin_token: None,
        pairing: None,
        device_admin: None,
        events: Some(events.clone()),
        sessions: Some(sessions.clone()),
        model_profiles: vec!["default".to_owned()],
        turn_runner: Some(runner.clone()),
        data_dir: None,
        cwd: None,
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    });
    Rig {
        state,
        token: paired.token,
        events,
        sessions,
        runner,
    }
}

async fn call(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: &str,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let response = build_router(state)
        .oneshot(request.body(Body::from(body.to_owned())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn until(mut ready: impl FnMut() -> bool) {
    for _ in 0..200 {
        if ready() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("the turn did not finish in time");
}

fn texts(page: &Value) -> Vec<String> {
    page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["text"].as_str().unwrap().to_owned())
        .collect()
}

impl Rig {
    async fn send(&self, method: &str, uri: &str, body: &str) -> (StatusCode, Value) {
        call(self.state.clone(), method, uri, Some(&self.token), body).await
    }

    async fn post(&self, uri: &str, body: &str) -> (StatusCode, Value) {
        self.send("POST", uri, body).await
    }

    async fn message(&self, text: &str) -> (StatusCode, Value) {
        self.post("/message", &json!({"text": text}).to_string())
            .await
    }

    async fn accepted(&self, text: &str) -> i64 {
        let before = self.runner.count();
        let (status, _) = self.message(text).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        until(|| self.runner.count() == before + 1).await;
        self.runner.calls().last().unwrap().user_message_id
    }

    async fn read(&self, through: i64) -> (StatusCode, Value) {
        let body = json!({"id": "kou", "through": through}).to_string();
        self.post("/sessions/read", &body).await
    }
}

#[tokio::test]
async fn a_message_persists_the_turn_and_calls_the_runner() {
    let rig = rig(Some("listo"));
    let (status, body) = rig
        .post(
            "/message",
            r#"{"text":"  hola  ","todo":{"id":" t-1 ","title":" Tarea ","due":" 2026-12-31 "}}"#,
        )
        .await;
    assert_eq!((status, body), (StatusCode::ACCEPTED, json!({"ok": true})));
    until(|| rig.runner.count() == 1).await;
    let turn = rig.runner.calls().remove(0);
    assert_eq!(
        (turn.session_id.as_str(), turn.text.as_str()),
        ("kou", "hola")
    );
    let todo = turn.todo.clone().expect("sanitized task");
    assert_eq!(
        (todo.id.as_str(), todo.title.as_str(), todo.due.as_deref()),
        ("t-1", "Tarea", Some("2026-12-31"))
    );
    let events = rig.events.since(0, 10).unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].id(), turn.user_message_id);
    match &events[0] {
        PushEvent::User(user) => {
            assert_eq!(user.text, "hola");
            assert_eq!(user.session_id.as_deref(), Some("kou"));
        }
        other => panic!("expected a user event, got {other:?}"),
    }
    assert!(matches!(&events[1], PushEvent::Message(message) if message.text == "listo"));
    until(|| rig.sessions.load_transcript("kou").unwrap().len() == 2).await;
    let transcript = rig.sessions.load_transcript("kou").unwrap();
    let roles: Vec<_> = transcript.iter().map(|message| message.role).collect();
    assert_eq!(roles, [TranscriptRole::User, TranscriptRole::Assistant]);
    assert_eq!(transcript[0].content, "hola");
    assert_eq!(transcript[1].content, "listo");
}

#[tokio::test]
async fn a_repeated_delivery_id_does_not_duplicate_the_turn() {
    let rig = rig(None);
    let id = "a".repeat(32);
    let body = format!(r#"{{"text":"hola","deliveryId":"{id}"}}"#);
    for _ in 0..2 {
        assert_eq!(rig.post("/message", &body).await.0, StatusCode::ACCEPTED);
    }
    until(|| rig.runner.count() == 1).await;
    assert_eq!(rig.events.since(0, 10).unwrap().len(), 1);
    assert_eq!(rig.sessions.load_transcript("kou").unwrap().len(), 1);
    let conflict = format!(r#"{{"text":"otra","deliveryId":"{id}"}}"#);
    assert_eq!(
        rig.post("/message", &conflict).await,
        (
            StatusCode::CONFLICT,
            json!({"error": "delivery_id_conflict"})
        )
    );
    let bad = r#"{"text":"hola","deliveryId":"ABC"}"#;
    assert_eq!(
        rig.post("/message", bad).await,
        (StatusCode::BAD_REQUEST, json!({"error": "invalid_request"}))
    );
}

#[tokio::test]
async fn unknown_sessions_and_invalid_bodies_are_refused() {
    let rig = rig(None);
    assert_eq!(
        rig.post("/message", r#"{"text":"hola","sessionId":"missing"}"#)
            .await,
        (StatusCode::NOT_FOUND, json!({"error": "not_found"}))
    );
    for (body, expected) in [
        ("", json!({"error": "Invalid JSON"})),
        ("nope", json!({"error": "Invalid JSON"})),
        (
            r#"{"text":"hola","extra":1}"#,
            json!({"error": "invalid_request"}),
        ),
        (r#"{"text":5}"#, json!({"error": "invalid_request"})),
        (r#"{"text":"   "}"#, json!({"error": "empty text"})),
        (
            r#"{"text":"hola","todo":{"id":"","title":"Rota"}}"#,
            json!({"error": "invalid_request"}),
        ),
    ] {
        assert_eq!(
            rig.post("/message", body).await,
            (StatusCode::BAD_REQUEST, expected),
            "{body}"
        );
    }
    let long = json!({"text": "x".repeat(32_001)}).to_string();
    let (status, body) = rig.post("/message", &long).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(body["error"].as_str().unwrap().contains("32000"));
    assert_eq!(
        rig.send("GET", "/history?sessionId=missing", "").await,
        (StatusCode::NOT_FOUND, json!({"error": "not_found"}))
    );
    assert_eq!(
        rig.post("/retry", r#"{"userMessageId":"1"}"#).await,
        (StatusCode::BAD_REQUEST, json!({"error": "invalid_request"}))
    );
    assert_eq!(rig.runner.count(), 0);
}

#[tokio::test]
async fn protected_chat_routes_require_a_bearer_token() {
    let rig = rig(None);
    for (method, uri, body) in [
        ("POST", "/message", r#"{"text":"hola"}"#),
        ("GET", "/history", ""),
        ("POST", "/retry", "{}"),
        ("POST", "/sessions/read", r#"{"id":"kou","through":1}"#),
        ("GET", "/settings", ""),
    ] {
        let (status, response) = call(rig.state.clone(), method, uri, None, body).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
        assert_eq!(response, json!({"error": "unauthorized"}));
        let (status, _) = call(rig.state.clone(), method, uri, Some("wrong"), body).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
    }
}

#[tokio::test]
async fn history_returns_protocol_rows_and_pages_backwards() {
    let rig = rig(Some("listo"));
    for text in ["uno", "dos", "tres"] {
        rig.accepted(text).await;
    }
    let (status, body) = rig.send("GET", "/history?limit=2", "").await;
    assert_eq!(status, StatusCode::OK);
    let typed: HistoryResponse = serde_json::from_value(body.clone()).unwrap();
    assert_eq!(
        (typed.cursor, typed.before, typed.epoch.as_str()),
        (6, Some(5), "test-epoch")
    );
    assert_eq!(typed.session_id.as_deref(), Some("kou"));
    assert_eq!(body["turn"], Value::Null);
    assert_eq!(body["call"], Value::Null);
    assert_eq!(typed.messages.len(), 2);
    assert_eq!(texts(&body), ["tres", "listo"]);
    assert_eq!(body["messages"][0]["kind"], "user");
    assert_eq!(body["messages"][0]["role"], "user");
    assert_eq!(body["messages"][1]["kind"], "message");
    assert_eq!(body["messages"][1]["role"], "assistant");
    assert!(body["messages"][0]["at"].as_str().unwrap().ends_with('Z'));
    assert!(matches!(&typed.messages[0], HistoryMessage::User(user) if user.id == 5));
    for (before, expected, next) in [
        (5, json!(["dos", "listo"]), 3),
        (3, json!(["uno", "listo"]), 1),
    ] {
        let (_, page) = rig
            .send("GET", &format!("/history?limit=2&before={before}"), "")
            .await;
        assert_eq!(
            (json!(texts(&page)), page["before"].clone()),
            (expected, json!(next))
        );
    }
    let (_, end) = rig.send("GET", "/history?limit=2&before=1", "").await;
    assert!(texts(&end).is_empty());
    assert_eq!(end["before"], Value::Null);
}

#[tokio::test]
async fn retry_records_the_event_and_replays_the_user_message() {
    let rig = rig(None);
    assert_eq!(
        rig.post("/retry", "{}").await,
        (StatusCode::NOT_FOUND, json!({"error": "nothing to retry"}))
    );
    let user_id = rig.accepted("falla").await;
    assert_eq!(
        rig.post("/retry", r#"{"userMessageId":99999}"#).await,
        (StatusCode::NOT_FOUND, json!({"error": "nothing to retry"}))
    );
    assert_eq!(
        rig.post("/retry", r#"{"errorId":500}"#).await,
        (
            StatusCode::BAD_REQUEST,
            json!({"error": "invalid error target"})
        )
    );
    let body = json!({"userMessageId": user_id}).to_string();
    assert_eq!(
        rig.post("/retry", &body).await,
        (StatusCode::ACCEPTED, json!({"ok": true}))
    );
    until(|| rig.runner.count() == 2).await;
    let retried = rig.runner.calls()[1].clone();
    assert_eq!(
        (
            retried.text.as_str(),
            retried.user_message_id,
            retried.retry
        ),
        ("falla", user_id, true)
    );
    let users = rig.sessions.load_transcript("kou").unwrap();
    let users = users
        .iter()
        .filter(|message| message.role == TranscriptRole::User)
        .count();
    assert_eq!(users, 1, "retrying never duplicates the user row");
    let events = rig.events.since(0, 20).unwrap();
    let retry = events
        .iter()
        .find_map(|event| match event {
            PushEvent::Retry(retry) => Some(retry),
            _ => None,
        })
        .unwrap();
    assert_eq!((retry.user_message_id, retry.error_id), (user_id, None));
    assert_eq!(rig.post("/retry", "").await.0, StatusCode::ACCEPTED);
    until(|| rig.runner.count() == 3).await;
    assert_eq!(rig.runner.calls()[2].user_message_id, user_id);
    let users = rig
        .events
        .since(0, 20)
        .unwrap()
        .iter()
        .filter(|e| matches!(e, PushEvent::User(_)))
        .count();
    assert_eq!(users, 1);
}

#[tokio::test]
async fn marking_a_session_read_tracks_unread_and_is_shared() {
    let rig = rig(Some("listo"));
    rig.accepted("uno").await;
    assert_eq!(rig.read(999).await, (StatusCode::OK, json!({"unread": 0})));
    match rig.events.since(0, 20).unwrap().last().unwrap() {
        PushEvent::Read(event) => {
            assert_eq!(event.session_id.as_deref(), Some("kou"));
            assert_eq!(event.through, 2, "the mark never passes the cursor");
        }
        other => panic!("expected a read event, got {other:?}"),
    }
    let notice: PushEvent = serde_json::from_value(json!({
        "id": 0, "kind": "message", "at": kou::gateway::devices::now_ms(),
        "sessionId": "kou", "text": "aviso"
    }))
    .unwrap();
    rig.events.append_new(notice).unwrap();
    rig.accepted("dos").await;
    let marks = || {
        rig.events
            .since(0, 30)
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                PushEvent::Read(read) => Some(read.through),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(marks(), vec![2, 5], "writing advances the shared mark");
    assert_eq!(rig.read(2).await, (StatusCode::OK, json!({"unread": 1})));
    assert_eq!(marks(), vec![2, 5], "an older mark never moves it back");
    assert_eq!(rig.read(7).await, (StatusCode::OK, json!({"unread": 0})));
    assert_eq!(
        rig.post("/sessions/read", r#"{"id":"missing","through":1}"#)
            .await,
        (StatusCode::NOT_FOUND, json!({"error": "not_found"}))
    );
    assert_eq!(
        rig.post("/sessions/read", r#"{"id":"kou","through":-1}"#)
            .await,
        (StatusCode::BAD_REQUEST, json!({"error": "invalid_request"}))
    );
}
