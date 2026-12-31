// `/update`: status and apply through the server installer hooks and through the desktop
// bridge files, with fake transports and no network access.
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use flate2::Compression;
use flate2::write::GzEncoder;
use http_body_util::BodyExt;
use kou::gateway::update_routes::{
    UpdateHooks, build_update_service_with, forget_update_service, install_update_service,
};
use kou::gateway::{CallRegistry, DefaultCallPipeline, GatewayState, TicketStore, build_router};
use kou::update::{
    BoxFuture, ExitFn, HttpResponse, RESTART_CODE, TransportError, UpdateTransport, WaitForIdle,
    sha256_hex,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::mpsc;
use tower::ServiceExt;

const TOKEN: &str = "secret-token";
const FEED: &str = "https://feed.test/kou-update.json";
const ARCHIVE_URL: &str = "https://feed.test/kou-server-99.0.0.tar.gz";

const PAYLOAD: &[(&str, &str)] = &[
    ("src/index.ts", "// new server\n"),
    (
        "packages/protocol/package.json",
        r#"{"name":"@kou/protocol","version":"99.0.0"}"#,
    ),
    ("packages/protocol/dist/index.js", "export {};\n"),
    ("package.json", r#"{"name":"kou","version":"99.0.0"}"#),
    (
        "package-lock.json",
        r#"{"lockfileVersion":3,"updated":true}"#,
    ),
];

#[derive(Clone, Default)]
struct MockTransport {
    routes: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
    calls: Arc<AtomicUsize>,
}

impl MockTransport {
    fn new() -> Self {
        Self::default()
    }

    fn route(self, url: &str, body: &[u8]) -> Self {
        self.routes
            .lock()
            .unwrap()
            .insert(url.to_owned(), body.to_vec());
        self
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl UpdateTransport for MockTransport {
    fn get<'a>(
        &'a self,
        url: &'a str,
        _accept: &'a str,
        _timeout_ms: u64,
    ) -> BoxFuture<'a, Result<HttpResponse, TransportError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let body = self.routes.lock().unwrap().get(url).cloned();
        Box::pin(async move {
            let body = body.ok_or_else(|| TransportError::Failed("unexpected url".to_owned()))?;
            Ok(HttpResponse {
                status: 200,
                content_length: Some(body.len() as u64),
                body,
            })
        })
    }
}

fn tar_gz(files: &[(&str, &str)]) -> Vec<u8> {
    let mut builder = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
    for (path, content) in files {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Regular);
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder
            .append_data(&mut header, *path, content.as_bytes())
            .unwrap();
    }
    builder.into_inner().unwrap().finish().unwrap()
}

fn signed_manifest(version: &str, archive: &[u8]) -> (String, String) {
    let key = SigningKey::from_bytes(&[7u8; 32]);
    let public = base64::engine::general_purpose::STANDARD.encode(key.verifying_key().to_bytes());
    let unsigned = format!(
        r#"{{"version":"{version}","notes":"Refresh","server":{{"file":"kou-server-{version}.tar.gz","sha256":"{}","size":{}}}}}"#,
        sha256_hex(archive),
        archive.len()
    );
    let signature =
        base64::engine::general_purpose::STANDARD.encode(key.sign(unsigned.as_bytes()).to_bytes());
    let body = format!(
        "{{{},\"signature\":\"{signature}\"}}",
        &unsigned[1..unsigned.len() - 1]
    );
    (body, public)
}

fn write_tree(root: &Path, files: &[(&str, &str)]) {
    for (relative, content) in files {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }
}

fn gateway_state(data: &Path, cwd: &Path) -> Arc<GatewayState> {
    Arc::new(GatewayState {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: None,
        devices: Arc::new(HashSet::from([TOKEN.to_owned()])),
        tickets: TicketStore::default(),
        host_admin_token: Some("admin-token".to_owned()),
        pairing: None,
        device_admin: None,
        events: None,
        sessions: None,
        model_profiles: Vec::new(),
        turn_runner: None,
        data_dir: Some(data.to_path_buf()),
        cwd: Some(cwd.to_path_buf()),
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

async fn call(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    body: &str,
) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_owned()))
        .unwrap();
    let response = build_router(state).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn update_routes_serve_status_and_apply_with_injected_wait_and_restart_hooks() {
    let temp = TempDir::new().unwrap();
    let base = temp.path().join("app");
    let data = temp.path().join("data");
    fs::create_dir_all(&data).unwrap();
    write_tree(
        &base,
        &[
            ("src/index.ts", "// old\n"),
            (
                "packages/protocol/package.json",
                r#"{"name":"@kou/protocol"}"#,
            ),
            ("packages/protocol/dist/index.js", "export {};\n"),
            ("package.json", r#"{"version":"1.0.0"}"#),
        ],
    );
    let archive = tar_gz(PAYLOAD);
    let (feed_body, public_key) = signed_manifest("99.0.0", &archive);
    let transport = MockTransport::new()
        .route(FEED, feed_body.as_bytes())
        .route(ARCHIVE_URL, &archive);
    let (exit_tx, mut exit_rx) = mpsc::unbounded_channel();
    let exit: ExitFn = Arc::new(move |code| {
        let _ = exit_tx.send(code);
    });
    let wait_calls = Arc::new(AtomicUsize::new(0));
    let counter = wait_calls.clone();
    let wait: WaitForIdle = Arc::new(move || {
        let counter = counter.clone();
        Box::pin(async move {
            counter.fetch_add(1, Ordering::SeqCst);
        })
    });
    let env = BTreeMap::from([("KOU_SERVER_UPDATE".to_owned(), "1".to_owned())]);
    let service = build_update_service_with(
        &data,
        Some(&base),
        UpdateHooks {
            feed_url: Some(FEED.to_owned()),
            transport: Some(Arc::new(transport.clone())),
            wait_for_idle: Some(wait),
            exit: Some(exit),
            desktop_host: Some(false),
            env: Some(env),
            restart_delay_ms: Some(0),
            update_public_key: Some(public_key),
            ..UpdateHooks::default()
        },
    );
    install_update_service(&data, service);
    let state = gateway_state(&data, &base);

    let (status, first) = call(state.clone(), "GET", "/update", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(first["current"], env!("CARGO_PKG_VERSION"));
    assert_eq!(first["latest"], "99.0.0");
    assert_eq!(
        (first["available"].as_bool(), first["canUpdate"].as_bool()),
        (Some(true), Some(true))
    );
    assert_eq!(first["state"], "idle");
    assert_eq!(transport.calls(), 1);
    let (_, _) = call(state.clone(), "GET", "/update", "").await;
    assert_eq!(
        transport.calls(),
        1,
        "the status cache answers inside the ttl"
    );

    let (status, started) = call(state.clone(), "POST", "/update", "").await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(started["state"], "applying");
    let code = tokio::time::timeout(Duration::from_secs(10), exit_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(code, RESTART_CODE);
    assert_eq!(wait_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        fs::read_to_string(base.join("src/index.ts")).unwrap(),
        "// new server\n"
    );

    let (status, repeated) = call(state, "POST", "/update", "").await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(repeated["state"], "applying");
    assert_eq!(wait_calls.load(Ordering::SeqCst), 1);
    assert!(exit_rx.try_recv().is_err());
    forget_update_service(&data);
}

struct DesktopEnv {
    previous: Option<String>,
}

impl DesktopEnv {
    fn enable() -> Self {
        let previous = std::env::var("KOU_DESKTOP_HOST").ok();
        unsafe { std::env::set_var("KOU_DESKTOP_HOST", "1") };
        Self { previous }
    }
}

impl Drop for DesktopEnv {
    fn drop(&mut self) {
        match &self.previous {
            Some(value) => unsafe { std::env::set_var("KOU_DESKTOP_HOST", value) },
            None => unsafe { std::env::remove_var("KOU_DESKTOP_HOST") },
        }
    }
}

#[tokio::test]
async fn desktop_host_mode_relays_update_status_and_requests_without_network() {
    let _env = DesktopEnv::enable();
    let temp = TempDir::new().unwrap();
    let data = temp.path().join("data");
    fs::create_dir_all(data.join("update")).unwrap();
    fs::write(
        data.join("update").join("status.json"),
        json!({
            "current": "1.0.0",
            "latest": "99.0.0",
            "available": true,
            "canUpdate": true,
            "state": "ready"
        })
        .to_string(),
    )
    .unwrap();
    let transport = MockTransport::new();
    let service = build_update_service_with(
        &data,
        Some(&data),
        UpdateHooks {
            feed_url: Some(FEED.to_owned()),
            transport: Some(Arc::new(transport.clone())),
            is_busy: Some(Arc::new(|| true)),
            update_public_key: Some("unused".to_owned()),
            ..UpdateHooks::default()
        },
    );
    install_update_service(&data, service);
    let state = gateway_state(&data, &data);

    let (status, bridge) = call(state.clone(), "GET", "/update", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (
            bridge["current"].as_str(),
            bridge["latest"].as_str(),
            bridge["available"].as_bool(),
            bridge["state"].as_str(),
            bridge["busy"].as_bool()
        ),
        (
            Some("1.0.0"),
            Some("99.0.0"),
            Some(true),
            Some("ready"),
            Some(true)
        )
    );
    assert_eq!(
        transport.calls(),
        0,
        "the desktop bridge never hits the feed"
    );

    let (status, applying) = call(state.clone(), "POST", "/update", "").await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(applying["state"], "applying");
    let request: Value = serde_json::from_str(
        &fs::read_to_string(data.join("update").join("request.json")).unwrap(),
    )
    .unwrap();
    assert!(request["at"].as_i64().is_some());
    assert_eq!(transport.calls(), 0);

    fs::write(
        data.join("update").join("status.json"),
        json!({
            "current": "1.0.0",
            "latest": null,
            "available": false,
            "canUpdate": false,
            "state": "idle"
        })
        .to_string(),
    )
    .unwrap();
    let (status, refused) = call(state, "POST", "/update", "").await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(refused["error"], "No update is available.");
    assert_eq!(transport.calls(), 0);
    forget_update_service(&data);
}
