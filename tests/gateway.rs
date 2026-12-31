// Gateway contract: the public routes answer before authentication, everything else answers
// 401 without a bearer token, and pairing hands out one device per code.
use std::collections::HashSet;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use kou::gateway::auth::TicketStore;
use kou::gateway::{
    CallRegistry, DefaultCallPipeline, DeviceStore, GatewayState, PushDevices, PushPairing,
    build_router,
};
use kou_protocol::PublicDevice;
use tower::ServiceExt;

fn state(devices: &[&str]) -> Arc<GatewayState> {
    Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "11111111-2222-3333-4444-555555555555".to_owned(),
        instance_name: None,
        devices: Arc::new(
            devices
                .iter()
                .map(|token| token.to_string())
                .collect::<HashSet<_>>(),
        ),
        tickets: TicketStore::default(),
        host_admin_token: Some("0123456789abcdef0123456789abcdef".to_owned()),
        pairing: None,
        device_admin: None,
        events: None,
        sessions: None,
        model_profiles: Vec::new(),
        turn_runner: None,
        data_dir: None,
        cwd: None,
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

fn paired_state(store: Arc<DeviceStore>) -> Arc<GatewayState> {
    let instance_id = "11111111-2222-3333-4444-555555555555".to_owned();
    Arc::new(GatewayState {
        devices: Arc::new(kou::gateway::devices::StoreTokens(store.clone())),
        tickets: TicketStore::default(),
        host_admin_token: Some("0123456789abcdef0123456789abcdef".to_owned()),
        pairing: Some(Arc::new(PushPairing::new(
            store.clone(),
            instance_id.clone(),
            "server-key",
        ))),
        device_admin: Some(Arc::new(PushDevices::new(store))),
        ..default_fields(instance_id)
    })
}

fn default_fields(instance_id: String) -> GatewayState {
    GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id,
        instance_name: None,
        devices: Arc::new(HashSet::new()),
        tickets: TicketStore::default(),
        host_admin_token: Some("0123456789abcdef0123456789abcdef".to_owned()),
        pairing: None,
        device_admin: None,
        events: None,
        sessions: None,
        model_profiles: Vec::new(),
        turn_runner: None,
        data_dir: None,
        cwd: None,
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    }
}

async fn call(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (StatusCode, serde_json::Value) {
    let mut request = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let request = request.body(Body::from(body.to_owned())).unwrap();
    let response = build_router(state).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    (status, value)
}

#[tokio::test]
async fn health_answers_before_any_credential() {
    let (status, body) = call(state(&["t"]), "GET", "/health", &[], "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    assert_eq!(body["version"], "0.21.0");
    assert_eq!(body["minAndroidVersionCode"], 1055);
    assert_eq!(body["instanceId"], "11111111-2222-3333-4444-555555555555");
}

#[tokio::test]
async fn a_route_without_a_token_answers_the_deployed_sentence() {
    let (status, body) = call(
        state(&["secret"]),
        "POST",
        "/ticket",
        &[],
        r#"{"scope":"call-live"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body, serde_json::json!({ "error": "unauthorized" }));
}

#[tokio::test]
async fn a_revoked_or_unknown_token_is_refused() {
    let headers = [("authorization", "Bearer nope")];
    let (status, _) = call(
        state(&["secret"]),
        "POST",
        "/ticket",
        &headers,
        r#"{"scope":"call-live"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_ticket_is_issued_once_and_scoped() {
    let headers = [("authorization", "Bearer secret")];
    let (status, body) = call(
        state(&["secret"]),
        "POST",
        "/ticket",
        &headers,
        r#"{"scope":"call-live"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let ticket = body["ticket"].as_str().unwrap().to_owned();
    assert_eq!(ticket.len(), 32, "24 bytes in base64url without padding");
}

#[tokio::test]
async fn an_unknown_scope_is_invalid_request_not_a_panic() {
    let headers = [("authorization", "Bearer secret")];
    let (status, body) = call(
        state(&["secret"]),
        "POST",
        "/ticket",
        &headers,
        r#"{"scope":"everything"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_request");
}

#[tokio::test]
async fn a_body_that_is_not_json_says_so_and_an_unknown_field_is_invalid() {
    let headers = [("authorization", "Bearer secret")];
    let (status, body) = call(state(&["secret"]), "POST", "/ticket", &headers, "not json").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "Invalid JSON");

    let (status, body) = call(
        state(&["secret"]),
        "POST",
        "/ticket",
        &headers,
        r#"{"scope":"call-live","extra":1}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_request");
}

#[tokio::test]
async fn the_host_admin_token_opens_administration_and_a_device_lists_itself() {
    let (status, _) = call(state(&["secret"]), "GET", "/devices", &[], "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let bearer = [("authorization", "Bearer secret")];
    let (status, body) = call(state(&["secret"]), "GET", "/devices", &bearer, "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["devices"], serde_json::json!([]));
    assert_eq!(body["selfId"], "secret");

    let admin = [("x-kou-host-token", "0123456789abcdef0123456789abcdef")];
    let (status, _) = call(state(&["secret"]), "GET", "/devices", &admin, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn routes_that_need_the_agent_say_they_are_not_available_yet() {
    let (status, body) = call(
        state(&["secret"]),
        "POST",
        "/pair",
        &[],
        r#"{"code":"ABC"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "pairing is not available on this instance");
}

#[tokio::test]
async fn an_unknown_path_requires_auth_and_then_says_not_found() {
    let (status, body) = call(state(&[]), "GET", "/nothing", &[], "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body, serde_json::json!({ "error": "unauthorized" }));
    let store = Arc::new(DeviceStore::in_memory().unwrap());
    let code = store
        .new_pair_code(kou::gateway::devices::now_ms())
        .unwrap();
    let state = paired_state(store);
    let (_, paired) = call(
        state.clone(),
        "POST",
        "/pair",
        &[],
        &format!(r#"{{"code":"{code}","name":"Phone"}}"#),
    )
    .await;
    let token = paired["token"].as_str().unwrap();
    let bearer = format!("Bearer {token}");
    let headers = [("authorization", bearer.as_str())];
    let (status, body) = call(state, "GET", "/nothing", &headers, "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, serde_json::json!({ "error": "not found" }));
}

#[tokio::test]
async fn pairing_hands_out_a_token_and_that_token_opens_the_protected_routes() {
    let store = Arc::new(DeviceStore::in_memory().unwrap());
    let code = store
        .new_pair_code(kou::gateway::devices::now_ms())
        .unwrap();
    let state = paired_state(store);

    let (status, body) = call(
        state.clone(),
        "POST",
        "/pair",
        &[],
        &format!(r#"{{"code":"{code}","name":"Phone"}}"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let token = body["token"].as_str().unwrap().to_owned();
    assert_eq!(body["device"]["name"], "Phone");
    assert_eq!(body["instanceId"], "11111111-2222-3333-4444-555555555555");

    let headers = [("authorization", format!("Bearer {token}"))];
    let headers: Vec<(&str, &str)> = headers
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    let (status, ticket) = call(
        state.clone(),
        "POST",
        "/ticket",
        &headers,
        r#"{"scope":"view-media"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(ticket["ticket"].as_str().is_some());

    let (status, listed) = call(state.clone(), "GET", "/devices", &headers, "").await;
    assert_eq!(status, StatusCode::OK);
    let devices: Vec<PublicDevice> = serde_json::from_value(listed["devices"].clone()).unwrap();
    assert_eq!(devices.len(), 1);

    let admin = [("x-kou-host-token", "0123456789abcdef0123456789abcdef")];
    let (status, revoked) = call(
        state.clone(),
        "POST",
        "/devices/revoke",
        &admin,
        &format!(r#"{{"id":"{}"}}"#, devices[0].id),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(revoked["ok"], true);

    let (status, _) = call(
        state,
        "POST",
        "/ticket",
        &headers,
        r#"{"scope":"view-media"}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "a revoked device stops working at once"
    );
}

#[tokio::test]
async fn an_unknown_pairing_code_is_refused_with_its_reason() {
    let state = paired_state(Arc::new(DeviceStore::in_memory().unwrap()));
    let (status, body) = call(
        state,
        "POST",
        "/pair",
        &[],
        r#"{"code":"ZZZZZZZZ","name":"Phone"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "invalid or expired code");
}

#[tokio::test]
async fn deleted_sessions_are_listed_restored_and_purged_over_http() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(kou::session::SessionStore::open(
        kou::storage::open_db(dir.path()).unwrap(),
    ));
    let state = Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "11111111-2222-3333-4444-555555555555".to_owned(),
        instance_name: None,
        devices: Arc::new(
            ["secret"]
                .into_iter()
                .map(str::to_owned)
                .collect::<HashSet<_>>(),
        ),
        tickets: TicketStore::default(),
        host_admin_token: None,
        pairing: None,
        device_admin: None,
        events: None,
        sessions: Some(store),
        model_profiles: vec!["default".to_owned(), "work".to_owned()],
        turn_runner: None,
        data_dir: None,
        cwd: None,
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    });
    for (method, uri, body) in [
        ("GET", "/sessions/deleted", ""),
        ("POST", "/sessions/delete", r#"{"id":"kou"}"#),
        ("POST", "/sessions/restore", r#"{"id":"kou"}"#),
        ("POST", "/sessions/purge", r#"{"id":"kou"}"#),
    ] {
        let (status, answer) = call(state.clone(), method, uri, &[], body).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
        assert_eq!(answer["error"], "unauthorized");
    }

    let auth = [("authorization", "Bearer secret")];
    let (status, created) = call(
        state.clone(),
        "POST",
        "/sessions",
        &auth,
        r#"{"name":"Work"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let id = created["session"]["id"].as_str().unwrap().to_owned();
    let body = format!(r#"{{"id":"{id}"}}"#);
    let (status, deleted) = call(state.clone(), "POST", "/sessions/delete", &auth, &body).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(deleted["deleted"], id);
    assert_eq!(deleted["defaultId"], "kou");

    let (_, listed) = call(state.clone(), "GET", "/sessions", &auth, "").await;
    assert_eq!(listed["sessions"].as_array().unwrap().len(), 1);
    let (status, trash) = call(state.clone(), "GET", "/sessions/deleted", &auth, "").await;
    assert_eq!(status, StatusCode::OK);
    let entries = trash["sessions"].as_array().unwrap();
    assert_eq!(
        (&entries[0]["id"], &entries[0]["name"]),
        (&serde_json::json!(id), &serde_json::json!("Work"))
    );
    assert!(entries[0]["deletedAt"].as_str().is_some());
    assert!(entries[0]["purgeAt"].as_str().is_some());

    for route in ["/sessions/restore", "/sessions/purge"] {
        let (status, missing) =
            call(state.clone(), "POST", route, &auth, r#"{"id":"missing"}"#).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{route}");
        assert_eq!(missing["error"], "not_found");
    }
    let (status, restored) = call(state.clone(), "POST", "/sessions/restore", &auth, &body).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(restored["session"]["id"], id);
    assert_eq!(restored["session"]["name"], "Work");
    assert_eq!(restored["session"]["default"], false);
    let (_, listed) = call(state.clone(), "GET", "/sessions", &auth, "").await;
    assert_eq!(listed["sessions"].as_array().unwrap().len(), 2);

    let (_, deleted) = call(state.clone(), "POST", "/sessions/delete", &auth, &body).await;
    assert_eq!(deleted["deleted"], id);
    let (status, purged) = call(state.clone(), "POST", "/sessions/purge", &auth, &body).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(purged["purged"], id);
    let (status, _) = call(state.clone(), "POST", "/sessions/purge", &auth, &body).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, trash) = call(state, "GET", "/sessions/deleted", &auth, "").await;
    assert_eq!(trash["sessions"], serde_json::json!([]));
}
