#![allow(dead_code)]
// Shared helpers for the final gateway tests.
use std::collections::HashSet;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode};
use futures_util::future::BoxFuture;
use http_body_util::BodyExt;
use kou::connectors::{ProbeRequestOptions, ProbeTransport};
use kou::gateway::event_store::EventStore;
use kou::gateway::setup::build_setup_service;
use kou::gateway::{
    CallRegistry, DefaultCallPipeline, GatewayState, TicketStore, TurnRequest, TurnRunner,
    build_router,
};
use kou::integrations::http::{HttpRequest, HttpResponse};
use kou::session::SessionStore;
use kou::update::{TransportError, UpdateService, UpdateServiceOptions, UpdateTransport};
use serde_json::{Value, json};
use tower::ServiceExt;

pub const TOKEN: &str = "secret-token";
pub const ADMIN: &str = "admin-token";

pub struct CaptureRunner {
    pub turns: Mutex<Vec<TurnRequest>>,
}
impl CaptureRunner {
    pub fn new() -> Arc<Self> {
        Arc::new(CaptureRunner {
            turns: Mutex::new(Vec::new()),
        })
    }
    pub fn texts(&self) -> Vec<String> {
        self.turns
            .lock()
            .unwrap()
            .iter()
            .map(|turn| turn.text.clone())
            .collect()
    }
}
impl TurnRunner for CaptureRunner {
    fn run<'a>(&'a self, turn: TurnRequest) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            self.turns.lock().unwrap().push(turn);
        })
    }
}

pub struct FakeTransport {
    pub calls: Mutex<Vec<String>>,
}
impl ProbeTransport for FakeTransport {
    fn send<'a>(
        &'a self,
        request: HttpRequest,
        _options: ProbeRequestOptions,
    ) -> BoxFuture<'a, Result<HttpResponse, String>> {
        self.calls.lock().unwrap().push(request.url.clone());
        Box::pin(async move {
            Ok(HttpResponse {
                status: 200,
                body: json!({ "data": [{ "id": "model-a" }] }).to_string(),
            })
        })
    }
}

pub async fn raw(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    token: Option<&str>,
    extra: Option<(&str, &str)>,
    body: Vec<u8>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    if let Some((name, value)) = extra {
        builder = builder.header(name, value);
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

pub async fn json_call(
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
        Some(("content-type", "application/json")),
        body.as_bytes().to_vec(),
    )
    .await;
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

struct OfflineUpdateTransport;

impl UpdateTransport for OfflineUpdateTransport {
    fn get<'a>(
        &'a self,
        _url: &'a str,
        _accept: &'a str,
        _timeout_ms: u64,
    ) -> kou::update::BoxFuture<'a, Result<kou::update::HttpResponse, TransportError>> {
        Box::pin(async { Err(TransportError::Failed("network down".to_owned())) })
    }
}

pub fn full_state(dir: &Path, runner: Option<Arc<dyn TurnRunner>>) -> Arc<GatewayState> {
    kou::gateway::update_routes::install_update_service(
        dir,
        Arc::new(UpdateService::new(UpdateServiceOptions {
            transport: Some(Arc::new(OfflineUpdateTransport)),
            ..UpdateServiceOptions::default()
        })),
    );
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let setup = build_setup_service(dir.to_path_buf(), dir.to_path_buf(), sessions.clone());
    Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: None,
        devices: Arc::new(HashSet::from([TOKEN.to_owned()])),
        tickets: TicketStore::default(),
        host_admin_token: Some(ADMIN.to_owned()),
        pairing: None,
        device_admin: None,
        events: Some(Arc::new(EventStore::in_memory().unwrap())),
        sessions: Some(sessions),
        model_profiles: vec!["default".to_owned()],
        turn_runner: runner,
        data_dir: Some(dir.to_path_buf()),
        cwd: Some(dir.to_path_buf()),
        google: None,
        setup: Some(setup),
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

pub fn percent(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

pub fn multipart(
    boundary: &str,
    fields: &[(&str, &str)],
    files: &[(&str, &str, &str, &[u8])],
) -> Vec<u8> {
    let mut body = Vec::new();
    for (name, value) in fields {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
            )
            .as_bytes(),
        );
    }
    for (name, filename, mime, data) in files {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\nContent-Type: {mime}\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(data);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}
