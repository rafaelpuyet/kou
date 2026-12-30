// Gateway stores: the pending feed answers a new cursor, resets on an epoch change and long-polls
// for news; the session routes create, rename and delete chats over the real store.
use std::collections::HashSet;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use kou::gateway::{
    CallRegistry, DefaultCallPipeline, DeviceStore, EventStore, GatewayState, TicketStore,
    build_router,
};
use kou::session::SessionStore;
use kou_protocol::PushEvent;
use tower::ServiceExt;

fn state(
    store: &Arc<DeviceStore>,
    events: Arc<EventStore>,
    sessions: Arc<SessionStore>,
    token: &str,
) -> Arc<GatewayState> {
    store
        .authenticate(token, kou::gateway::devices::now_ms())
        .ok();
    Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: Some("Home".to_owned()),
        devices: Arc::new(kou::gateway::devices::StoreTokens(store.clone())),
        tickets: TicketStore::default(),
        host_admin_token: None,
        pairing: None,
        device_admin: None,
        events: Some(events),
        sessions: Some(sessions),
        model_profiles: vec!["default".to_owned(), "work".to_owned()],
        turn_runner: None,
        data_dir: None,
        cwd: None,
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

fn paired() -> (Arc<DeviceStore>, String) {
    let store = Arc::new(DeviceStore::in_memory().unwrap());
    let now = kou::gateway::devices::now_ms();
    let code = store.new_pair_code(now).unwrap();
    let outcome = store
        .redeem(&code, "Phone", None, now, kou::gateway::MAX_DEVICES)
        .unwrap();
    let kou::gateway::PairOutcome::Paired(paired) = outcome else {
        panic!("expected a paired device")
    };
    (store, paired.token.clone())
}

async fn call(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    token: &str,
    body: &str,
) -> (StatusCode, serde_json::Value) {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {token}"))
        .body(Body::from(body.to_owned()))
        .unwrap();
    let response = build_router(state).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
    )
}

#[tokio::test]
async fn the_feed_answers_new_events_after_a_cursor_and_a_stale_epoch_asks_for_a_reset() {
    let (store, token) = paired();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let state = state(&store, events.clone(), sessions, &token);
    let event: PushEvent = serde_json::from_value(serde_json::json!({
        "id": 1, "kind": "message", "at": 100, "text": "hi", "sessionId": "kou"
    }))
    .unwrap();
    events.append(&event).unwrap();

    let (status, page) = call(
        state.clone(),
        "GET",
        "/pending?since=0&epoch=test-epoch",
        &token,
        "",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["cursor"], 1);
    assert_eq!(page["epoch"], "test-epoch");
    assert_eq!(page["events"][0]["text"], "hi");
    assert_eq!(page["instanceName"], "Home");

    let (_, stale) = call(
        state.clone(),
        "GET",
        "/pending?since=1&epoch=old-epoch",
        &token,
        "",
    )
    .await;
    assert_eq!(stale["reset"], true);
    assert_eq!(stale["events"], serde_json::json!([]));
    assert_eq!(stale["cursor"], 1);
}

#[tokio::test]
async fn a_phone_event_hides_internal_tool_fields_and_normalizes_the_reaction_time() {
    let (store, token) = paired();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let state = state(&store, events.clone(), sessions, &token);

    let handle = kou::gateway::push::request_approval(
        &state,
        kou::gateway::push::ApprovalRequest {
            tool: "send_message".to_owned(),
            reason: "writes".to_owned(),
            args: Some(serde_json::json!({ "secret": true })),
            timeout_ms: Some(60_000),
            ..Default::default()
        },
        None,
    )
    .unwrap();
    assert_eq!(handle.event.id, 1);
    for (id, value) in [
        (
            2,
            serde_json::json!({"id": 2, "kind": "approval-done", "at": 6, "requestId": "r2", "side": "always"}),
        ),
        (
            3,
            serde_json::json!({"id": 3, "kind": "reaction", "at": 1_700_000_000_000i64, "messageId": 1, "emoji": "👍"}),
        ),
        (
            4,
            serde_json::json!({"id": 4, "kind": "question-done", "questionId": 9, "answer": "a"}),
        ),
    ] {
        let event: PushEvent = serde_json::from_value(value).unwrap();
        events.append(&event).unwrap();
        assert_eq!(event.id(), id);
    }

    let (_, page) = call(
        state,
        "GET",
        "/pending?since=0&epoch=test-epoch",
        &token,
        "",
    )
    .await;
    let items = page["events"].as_array().unwrap();
    assert!(
        items[0].get("tool").is_none(),
        "internal tool name never leaves the server"
    );
    assert!(items[0].get("args").is_none());
    assert!(items[0].get("recovery").is_none());
    assert_eq!(
        items[1]["side"], "no",
        "only the person's own 'once' travels"
    );
    assert!(
        items[2]["at"].as_str().unwrap().starts_with("2023-11-14T"),
        "a reaction time is an ISO string"
    );
    assert_eq!(
        items[3]["id"], 9,
        "a closed question answers under the question id"
    );
}

#[tokio::test]
async fn a_long_poll_returns_as_soon_as_news_arrives() {
    let (store, token) = paired();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let state = state(&store, events.clone(), sessions, &token);

    let writer = events.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let event: PushEvent = serde_json::from_value(
            serde_json::json!({"id": 1, "kind": "notice", "at": 1, "text": "news"}),
        )
        .unwrap();
        writer.append(&event).unwrap();
    });
    let started = std::time::Instant::now();
    let (status, page) = call(
        state,
        "GET",
        "/pending?since=0&wait=2000&epoch=test-epoch",
        &token,
        "",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["events"][0]["text"], "news");
    assert!(
        started.elapsed() < std::time::Duration::from_millis(1500),
        "the wait ended on news, not on the timeout"
    );
}

#[tokio::test]
async fn sessions_are_created_renamed_pointed_at_a_profile_and_deleted() {
    let (store, token) = paired();
    let dir = tempfile::tempdir().unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::open(
        kou::storage::open_db(dir.path()).unwrap(),
    ));
    let state = state(&store, events, sessions, &token);

    let (status, listed) = call(state.clone(), "GET", "/sessions", &token, "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        listed["sessions"].as_array().unwrap().len(),
        1,
        "the migrated default exists"
    );

    let (status, created) = call(
        state.clone(),
        "POST",
        "/sessions",
        &token,
        r#"{"name":"Work"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let id = created["session"]["id"].as_str().unwrap().to_owned();

    let (status, renamed) = call(
        state.clone(),
        "POST",
        "/sessions/rename",
        &token,
        &format!(r#"{{"id":"{id}","name":"Work notes"}}"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(renamed["session"]["name"], "Work notes");

    let (status, profiled) = call(
        state.clone(),
        "POST",
        "/sessions/profile",
        &token,
        &format!(r#"{{"id":"{id}","profile":"work"}}"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(profiled["session"]["modelProfile"], "work");

    let (status, unknown) = call(
        state.clone(),
        "POST",
        "/sessions/profile",
        &token,
        &format!(r#"{{"id":"{id}","profile":"nope"}}"#),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(unknown["error"], "unknown_model_profile");

    let (status, deleted) = call(
        state.clone(),
        "POST",
        "/sessions/delete",
        &token,
        &format!(r#"{{"id":"{id}"}}"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(deleted["deleted"], id);
    assert_eq!(deleted["defaultId"], "kou");

    let (status, last) = call(state, "POST", "/sessions/delete", &token, r#"{"id":"kou"}"#).await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "the installation never runs out of sessions"
    );
    assert_eq!(last["error"], "last_session");
}

#[tokio::test]
async fn a_duplicate_session_name_is_a_conflict_and_a_missing_one_is_not_found() {
    let (store, token) = paired();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let state = state(&store, events, sessions, &token);

    let (status, _) = call(
        state.clone(),
        "POST",
        "/sessions",
        &token,
        r#"{"name":"Kou"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (status, body) = call(
        state,
        "POST",
        "/sessions/rename",
        &token,
        r#"{"id":"missing","name":"X"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "not_found");
}

#[tokio::test]
async fn an_unauthenticated_device_token_cannot_touch_sessions() {
    let (store, _token) = paired();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    let state = state(&store, events, sessions, "someone-else");
    let empty: HashSet<String> = HashSet::new();
    let _ = empty;
    let (status, body) = call(state, "GET", "/sessions", "not-a-token", "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "unauthorized");
}
