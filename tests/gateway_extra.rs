// Gateway completion flows: Google routes, routines, admin MCP/usage/models, media, setup,
// vault and auth on every added route.
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode};
use http_body_util::BodyExt;
use kou::gateway::event_store::EventStore;
use kou::gateway::setup::build_setup_service;
use kou::gateway::{CallRegistry, DefaultCallPipeline, GatewayState, TicketStore, build_router};
use kou::integrations::{GoogleOptions, GoogleService};
use kou::routine::{RoutineJobDef, Schedule, create_routine_job};
use kou::session::SessionStore;
use kou::storage::open_db;
use kou::usage::{UsageEntry, UsageOrigin, UsageOutcome, append_usage};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

const TOKEN: &str = "secret-token";

fn sessions_for(dir: &Path) -> Arc<SessionStore> {
    let store = Arc::new(SessionStore::open(open_db(dir).unwrap()));
    store.ensure_sessions().unwrap();
    store
}

fn state_for(
    dir: &Path,
    sessions: Arc<SessionStore>,
    google: Option<Arc<GoogleService>>,
) -> Arc<GatewayState> {
    let setup = build_setup_service(dir.to_path_buf(), dir.to_path_buf(), sessions.clone());
    Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: None,
        devices: Arc::new(HashSet::from([TOKEN.to_owned()])),
        tickets: TicketStore::default(),
        host_admin_token: Some("admin-token".to_owned()),
        pairing: None,
        device_admin: None,
        events: Some(Arc::new(EventStore::in_memory().unwrap())),
        sessions: Some(sessions),
        model_profiles: vec!["default".to_owned(), "work".to_owned()],
        turn_runner: None,
        data_dir: Some(dir.to_path_buf()),
        cwd: Some(dir.to_path_buf()),
        google,
        setup: Some(setup),
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

async fn raw(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    token: Option<&str>,
    content_type: Option<&str>,
    body: Vec<u8>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    if let Some(content_type) = content_type {
        builder = builder.header("content-type", content_type);
    }
    let response = build_router(state)
        .oneshot(builder.body(Body::from(body)).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec();
    (status, headers, bytes)
}

async fn call(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: &str,
) -> (StatusCode, Value) {
    let (status, _, bytes) = raw(
        state,
        method,
        uri,
        token,
        Some("application/json"),
        body.as_bytes().to_vec(),
    )
    .await;
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn get(state: Arc<GatewayState>, uri: &str) -> (StatusCode, Value) {
    call(state, "GET", uri, Some(TOKEN), "").await
}
async fn post(state: Arc<GatewayState>, uri: &str, body: &str) -> (StatusCode, Value) {
    call(state, "POST", uri, Some(TOKEN), body).await
}
async fn delete(state: Arc<GatewayState>, uri: &str, body: &str) -> (StatusCode, Value) {
    call(state, "DELETE", uri, Some(TOKEN), body).await
}

#[tokio::test]
async fn google_callback_is_public_and_the_rest_requires_a_bearer() {
    let dir = TempDir::new().unwrap();
    let mut options = GoogleOptions::new(dir.path());
    options.client_id = Some("synthetic-client-id.apps.example.com".to_owned());
    options.client_secret = Some("synthetic-secret".to_owned());
    let state = state_for(
        dir.path(),
        sessions_for(dir.path()),
        Some(Arc::new(GoogleService::new(options))),
    );
    let (status, headers, bytes) = raw(
        state.clone(),
        "GET",
        "/integrations/google/callback?state=missing",
        None,
        None,
        Vec::new(),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "callback answers before auth"
    );
    assert!(
        headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/html")
    );
    assert!(String::from_utf8_lossy(&bytes).contains("Google"));
    for (method, uri) in [
        ("GET", "/integrations/google"),
        ("POST", "/integrations/google/auth"),
        ("POST", "/integrations/google/disconnect"),
    ] {
        let (status, body) = call(state.clone(), method, uri, None, "{}").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
        assert_eq!(body["error"], "unauthorized");
    }
    let (status, status_body) = get(state.clone(), "/integrations/google").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(status_body["available"], true);
    assert_eq!(status_body["connected"], false);
    let (status, auth) = post(state, "/integrations/google/auth", "{}").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        auth["url"]
            .as_str()
            .unwrap()
            .contains("accounts.google.com")
    );
}

#[tokio::test]
async fn routines_list_and_profile_update_use_the_real_store() {
    let dir = TempDir::new().unwrap();
    create_routine_job(
        dir.path(),
        RoutineJobDef {
            name: "daily".to_owned(),
            title: Some("Daily report".to_owned()),
            schedule: Some(Schedule::Daily {
                hour: 20,
                minute: 0,
            }),
            prompt: "How is the day going?".to_owned(),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    let state = state_for(dir.path(), sessions_for(dir.path()), None);
    let (status, listed) = get(state.clone(), "/routines").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["routines"][0]["id"], "daily");
    assert_eq!(listed["routines"][0]["name"], "Daily report");
    assert_eq!(listed["routines"][0]["schedule"], "every day 20:00");
    assert_eq!(listed["routines"][0]["prompt"], "How is the day going?");
    assert_eq!(listed["routines"][0]["modelProfile"], "");
    let (status, updated) = post(
        state.clone(),
        "/routines/profile",
        r#"{"id":"daily","profile":"work"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["routines"][0]["modelProfile"], "work");
    assert_eq!(
        kou::routine::load_routine_jobs(dir.path()).unwrap()[0]
            .profile
            .as_deref(),
        Some("work")
    );
    let (status, error) = post(
        state.clone(),
        "/routines/profile",
        r#"{"id":"daily","profile":"nope"}"#,
    )
    .await;
    assert_eq!(
        (status, error["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("unknown_model_profile"))
    );
    let (status, error) = post(
        state.clone(),
        "/routines/profile",
        r#"{"id":"missing","profile":"work"}"#,
    )
    .await;
    assert_eq!(
        (status, error["error"].as_str()),
        (StatusCode::NOT_FOUND, Some("routine_not_found"))
    );
    let (status, cleared) =
        post(state, "/routines/profile", r#"{"id":"daily","profile":""}"#).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["routines"][0]["modelProfile"], "");
}

#[tokio::test]
async fn usage_models_and_config_routes_are_authenticated_and_persistent() {
    let dir = TempDir::new().unwrap();
    fs::write(
        dir.path().join("kou.config.json"),
        serde_json::to_string_pretty(&json!({
            "$comment": "keep me",
            "modelProfiles": { "default": { "name": "Base", "primary": { "provider": "openai", "model": "gpt-4o-mini" } } },
            "decisionModel": { "provider": "openai", "model": "old" }
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        dir.path().join("providers.json"),
        json!({ "linked": { "api": "openai-completions", "baseURL": "https://api.example.test/v1", "apiKeyEnv": "LINKED_KEY", "models": ["a"] } }).to_string(),
    )
    .unwrap();
    append_usage(
        dir.path(),
        &UsageEntry {
            at: "2026-12-29T10:00:00.000Z".to_owned(),
            day: kou::usage::local_day_now(),
            origin: UsageOrigin::Chat,
            session_id: None,
            routine_name: None,
            provider: "openai".to_owned(),
            model: "gpt-4o-mini".to_owned(),
            outcome: UsageOutcome::Ok,
            error_class: None,
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 2,
            cache_write_tokens: 0,
        },
    );
    let state = state_for(dir.path(), sessions_for(dir.path()), None);
    for (method, uri) in [
        ("GET", "/usage"),
        ("GET", "/models"),
        ("GET", "/model-profiles"),
        ("GET", "/decision-model"),
    ] {
        let (status, _) = call(state.clone(), method, uri, None, "").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
    }
    let (status, usage) = get(state.clone(), "/usage?days=0").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (
            usage["totals"]["requests"].as_i64(),
            usage["totals"]["inputTokens"].as_i64()
        ),
        (Some(1), Some(10))
    );
    let (status, all_time) = get(state.clone(), "/usage").await;
    assert_eq!(
        (status, all_time["totals"]["requests"].as_i64()),
        (StatusCode::OK, Some(1))
    );
    let (status, _) = get(state.clone(), "/usage?days=3").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, models) = get(state.clone(), "/models").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(models["current"]["model"], "openai/gpt-4o-mini");
    assert!(
        models["providers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["name"] == "linked" && p["origin"] == "config")
    );

    let (status, saved) = post(
        state.clone(),
        "/model-profiles",
        r#"{"profiles":[{"id":"default","name":"Base","primary":{"provider":"openai","model":"gpt-5"}},{"name":"Flash","primary":{"provider":"openai","model":"m"}}]}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(
        (
            saved["profiles"][0]["name"].as_str(),
            saved["profiles"][1]["name"].as_str()
        ),
        (Some("Base"), Some("Flash"))
    );
    let persisted: Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("kou.config.json")).unwrap())
            .unwrap();
    assert_eq!(persisted["$comment"], "keep me");
    assert_eq!(
        persisted["modelProfiles"]["default"]["primary"]["model"],
        "gpt-5"
    );
    let (status, _) = post(
        state.clone(),
        "/model-profiles",
        r#"{"profiles":[{"name":"Flash","primary":{"provider":"openai","model":"m"}}]}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, decision) = post(
        state.clone(),
        "/decision-model",
        r#"{"provider":" opencode-zen ","model":" jev-1.13-free "}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{decision}");
    assert_eq!(
        (decision["provider"].as_str(), decision["model"].as_str()),
        (Some("opencode-zen"), Some("jev-1.13-free"))
    );
    let persisted: Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("kou.config.json")).unwrap())
            .unwrap();
    assert_eq!(persisted["decisionModel"]["provider"], "opencode-zen");
    assert_eq!(persisted["$comment"], "keep me");
    let (status, _) = post(
        state.clone(),
        "/providers/custom-models",
        r#"{"provider":"linked","model":"b"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = delete(state.clone(), "/providers", r#"{"name":"linked"}"#).await;
    assert_eq!(status, StatusCode::OK);
    let providers: Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("providers.json")).unwrap())
            .unwrap();
    assert!(providers.get("linked").is_none());

    // The account that pays for a second provider takes it along, and neither comes back.
    fs::write(
        dir.path().join("providers.json"),
        r#"{"opencode": {}, "opencode-zen": {}, "other": {}}"#,
    )
    .unwrap();
    let (status, _) = delete(state.clone(), "/providers", r#"{"name":"opencode"}"#).await;
    assert_eq!(status, StatusCode::OK);
    let providers: Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("providers.json")).unwrap())
            .unwrap();
    assert_eq!(providers, json!({"other": {}}));
    assert!(kou::connectors::provider_dismissed(
        "opencode-zen",
        dir.path()
    ));
}

#[tokio::test]
async fn mcp_manifest_crud_access_and_reload_never_leak_secrets() {
    let dir = TempDir::new().unwrap();
    let state = state_for(dir.path(), sessions_for(dir.path()), None);
    let (status, added) = post(
        state.clone(),
        "/mcp",
        r#"{"name":"remote","url":"https://mcp.example/sse","headers":{"Authorization":"Bearer relay-secret"}}"#,
    )
    .await;
    assert_eq!((status, added), (StatusCode::OK, json!({ "ok": true })));
    let (status, listed) = get(state.clone(), "/mcp").await;
    assert_eq!(status, StatusCode::OK);
    let text = listed.to_string();
    assert!(!text.contains("relay-secret") && !text.contains("Authorization"));
    let remote = listed["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == "remote")
        .unwrap();
    assert_eq!(
        (remote["hasHeaders"].as_bool(), remote["hasEnv"].as_bool()),
        (Some(true), Some(false))
    );

    let (status, _) = post(
        state.clone(),
        "/mcp/access",
        r#"{"name":"remote","kouAccess":{"ask":true,"tools":{"search":"deny"}}}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let manifest = fs::read_to_string(dir.path().join("mcp.json")).unwrap();
    assert!(manifest.contains("\"ask\": true") && manifest.contains("\"search\": \"deny\""));
    let (status, _) = post(
        state.clone(),
        "/mcp/access",
        r#"{"name":"remote","kouAccess":{"tools":{"search":"allow"}}}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, reloaded) = post(state.clone(), "/mcp/reload", "{}").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        reloaded["servers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["name"] == "remote")
    );
    assert!(dir.path().join("mcp.reload").exists());
    let (status, _) = delete(state.clone(), "/mcp", r#"{"name":"remote"}"#).await;
    assert_eq!(status, StatusCode::OK);
    let (_, empty) = get(state, "/mcp").await;
    assert_eq!(empty["servers"], json!([]));
}

#[tokio::test]
async fn upload_media_and_todos_serve_files_safely() {
    let dir = TempDir::new().unwrap();
    let state = state_for(dir.path(), sessions_for(dir.path()), None);
    let (status, _, bytes) = raw(
        state.clone(),
        "POST",
        "/upload?name=foto.jpg&caption=look",
        Some(TOKEN),
        Some("image/jpeg"),
        vec![1, 2, 3, 4],
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let uploaded: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(uploaded["ok"], true);
    let path = uploaded["path"].as_str().unwrap();
    assert!(path.contains("inbox") && path.ends_with("-foto.jpg"));
    let media_uri = uploaded["media"].as_str().unwrap();
    assert!(media_uri.starts_with("/media?path="));
    let (status, headers, served) = raw(
        state.clone(),
        "GET",
        media_uri,
        Some(TOKEN),
        None,
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["content-type"], "image/jpeg");
    assert_eq!(served, vec![1, 2, 3, 4]);

    fs::write(dir.path().join("secret.txt"), b"secret").unwrap();
    let (status, _, error) = raw(
        state.clone(),
        "GET",
        "/media?path=..%2Fsecret.txt",
        Some(TOKEN),
        None,
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(String::from_utf8_lossy(&error).contains("outside the inbox"));
    let huge = vec![0u8; kou::gateway::http::MAX_UPLOAD + 1];
    let (status, _, _) = raw(
        state.clone(),
        "POST",
        "/upload?name=big.bin",
        Some(TOKEN),
        Some("application/octet-stream"),
        huge,
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    let (status, empty) = get(state.clone(), "/todos").await;
    assert_eq!((status, &empty["items"]), (StatusCode::OK, &json!([])));
    let todo_dir = dir.path().join("todo");
    fs::create_dir_all(&todo_dir).unwrap();
    fs::write(
        todo_dir.join("items.json"),
        json!({ "next_id": 3, "items": [
            { "id": "t-1", "title": "Pay rent", "content": "January", "due": "2026-01-31", "sessionId": "work" },
            { "id": "t-2", "title": "Later", "due": "2026-03-01" }
        ] }).to_string(),
    )
    .unwrap();
    let (status, all) = get(state.clone(), "/todos").await;
    assert_eq!(
        (status, all["items"].as_array().unwrap().len()),
        (StatusCode::OK, 2)
    );
    let (_, due) = get(state, "/todos?due=2026-02-01").await;
    assert_eq!(
        (
            due["items"].as_array().unwrap().len(),
            due["items"][0]["id"].as_str()
        ),
        (1, Some("t-1"))
    );
}

#[tokio::test]
async fn setup_reports_state_advances_and_finishes_once() {
    let dir = TempDir::new().unwrap();
    let state = state_for(dir.path(), sessions_for(dir.path()), None);
    let (status, initial) = get(state.clone(), "/setup").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (initial["step"].as_str(), &initial["model"]),
        (Some("model"), &Value::Null)
    );
    let downloads: Vec<&str> = initial["downloads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(downloads, vec!["tts", "stt", "embedder", "reranker"]);
    let (status, not_ready) = post(state.clone(), "/setup/message", r#"{"text":"hello"}"#).await;
    assert_eq!(
        (status, not_ready["error"].as_str()),
        (StatusCode::CONFLICT, Some("not_ready"))
    );
    fs::write(
        dir.path().join("kou.config.json"),
        json!({ "modelProfiles": { "default": { "name": "Default", "primary": { "provider": "openai", "model": "chat-model" } } } }).to_string(),
    )
    .unwrap();
    let (status, ready) = get(state.clone(), "/setup").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (
            ready["step"].as_str(),
            ready["model"]["provider"].as_str(),
            ready["model"]["model"].as_str()
        ),
        (Some("sessions"), Some("openai"), Some("chat-model"))
    );
    let (status, finished) = post(
        state.clone(),
        "/setup/finish",
        r#"{"sessions":[{"name":"Studies","context":"Prepares an exam."},{"name":"Home"}]}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{finished}");
    assert_eq!(finished["state"]["step"], "done");
    assert_eq!(finished["sessions"][0]["name"], "Studies");
    assert_eq!(finished["sessions"][0]["default"], true);
    assert_eq!(finished["sessions"][1]["name"], "Home");
    let (_, after) = get(state.clone(), "/setup").await;
    assert_eq!(
        (after["step"].as_str(), &after["messages"]),
        (Some("done"), &json!([]))
    );
    let (status, repeated) = post(
        state,
        "/setup/finish",
        r#"{"sessions":[{"name":"Studies"},{"name":"Home"}]}"#,
    )
    .await;
    assert_eq!(
        (status, repeated["state"]["step"].as_str()),
        (StatusCode::OK, Some("done"))
    );
}

#[tokio::test]
async fn vault_and_simple_unavailable_routes_answer_over_http() {
    let dir = TempDir::new().unwrap();
    let state = state_for(dir.path(), sessions_for(dir.path()), None);
    let (status, vault) = get(state.clone(), "/vault/status").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (vault["hasPin"].as_bool(), vault["unlocked"].as_bool()),
        (Some(false), Some(false))
    );
    let (status, locked) = get(state.clone(), "/vault/credentials").await;
    assert_eq!(
        (status, locked["code"].as_str()),
        (StatusCode::LOCKED, Some("vault_pin_not_set"))
    );
    let (status, invalid) = post(state.clone(), "/vault/pin", r#"{"pin":"12345"}"#).await;
    assert_eq!(
        (status, invalid["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("invalid_pin_format"))
    );
    let (status, connectors) = get(state.clone(), "/connectors").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        connectors["connectors"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["id"] == "opencode")
    );
    let (status, voice) = post(state.clone(), "/voice/prepare", "{}").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(voice["ok"], true);
    assert!(voice["models"]["stt"].is_object());
    let (status, import) = post(state, "/connectors/import", "{}").await;
    assert_eq!(
        (status, import["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("invalid_request"))
    );
}

#[tokio::test]
async fn all_added_routes_require_the_bearer_token() {
    let dir = TempDir::new().unwrap();
    let state = state_for(dir.path(), sessions_for(dir.path()), None);
    for (method, uri) in [
        ("GET", "/routines"),
        ("POST", "/routines/profile"),
        ("GET", "/mcp"),
        ("POST", "/mcp"),
        ("DELETE", "/mcp"),
        ("POST", "/mcp/access"),
        ("POST", "/mcp/reload"),
        ("GET", "/usage"),
        ("GET", "/models"),
        ("DELETE", "/providers"),
        ("POST", "/providers/custom-models"),
        ("GET", "/model-profiles"),
        ("POST", "/model-profiles"),
        ("GET", "/decision-model"),
        ("POST", "/decision-model"),
        ("POST", "/upload"),
        ("GET", "/media"),
        ("GET", "/todos"),
        ("GET", "/setup"),
        ("POST", "/setup/message"),
        ("POST", "/setup/finish"),
        ("GET", "/vault/status"),
        ("POST", "/vault/lock"),
        ("GET", "/vault/credentials"),
        ("GET", "/connectors"),
        ("POST", "/connectors/import"),
        ("POST", "/voice/prepare"),
        ("POST", "/dictation/prepare"),
        ("POST", "/memory/prepare"),
    ] {
        let (status, body) = call(state.clone(), method, uri, None, "{}").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
        assert_eq!(body["error"], "unauthorized", "{method} {uri}");
    }
}
