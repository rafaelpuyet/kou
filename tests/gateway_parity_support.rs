#![allow(dead_code)]
// Shared helpers for the gateway parity tests.
use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;

use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode};
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use futures_util::future::BoxFuture;
use http_body_util::BodyExt;
use kou::gateway::{CallRegistry, DefaultCallPipeline, GatewayState, TicketStore, build_router};
use kou::mcp::{McpError, Transport};
use kou::update::{BoxFuture as UpdateFuture, HttpResponse, TransportError, UpdateTransport};
use serde_json::Value;
use tower::ServiceExt;

pub const TOKEN: &str = "secret-token";
pub const ADMIN: &str = "admin-token";

pub fn base_state(dir: Option<&Path>) -> GatewayState {
    GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: Some("Home".to_owned()),
        devices: Arc::new(HashSet::from([TOKEN.to_owned()])),
        tickets: TicketStore::default(),
        host_admin_token: Some(ADMIN.to_owned()),
        pairing: None,
        device_admin: None,
        events: None,
        sessions: None,
        model_profiles: Vec::new(),
        turn_runner: None,
        data_dir: dir.map(Path::to_path_buf),
        cwd: dir.map(Path::to_path_buf),
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    }
}

pub async fn raw(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    token: Option<&str>,
    extra: Option<(&str, &str)>,
    body: &str,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    if let Some((name, value)) = extra {
        builder = builder.header(name, value);
    }
    builder = builder.header("content-type", "application/json");
    let response = build_router(state)
        .oneshot(builder.body(Body::from(body.to_owned())).unwrap())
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

pub async fn call(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: &str,
) -> (StatusCode, Value) {
    let (status, _, bytes) = raw(state, method, uri, token, None, body).await;
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

pub struct StubUpdateTransport {
    pub fetches: Arc<AtomicUsize>,
    pub body: Vec<u8>,
}

impl UpdateTransport for StubUpdateTransport {
    fn get<'a>(
        &'a self,
        _url: &'a str,
        _accept: &'a str,
        _timeout_ms: u64,
    ) -> UpdateFuture<'a, Result<HttpResponse, TransportError>> {
        self.fetches
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let body = self.body.clone();
        Box::pin(async move {
            Ok(HttpResponse {
                status: 200,
                content_length: Some(body.len() as u64),
                body,
            })
        })
    }
}

pub fn signed_manifest() -> (Vec<u8>, String) {
    let key = SigningKey::from_bytes(&[7u8; 32]);
    let public = base64::engine::general_purpose::STANDARD.encode(key.verifying_key().to_bytes());
    let payload = format!(
        r#"{{"version":"99.0.0","notes":"Refresh","server":{{"file":"kou-server.tar.gz","sha256":"{}","size":10}}}}"#,
        "a".repeat(64)
    );
    let signature = key.sign(payload.as_bytes());
    let encoded = base64::engine::general_purpose::STANDARD.encode(signature.to_bytes());
    let body = format!(
        "{},\"signature\":\"{encoded}\"}}",
        &payload[..payload.len() - 1]
    );
    (body.into_bytes(), public)
}

pub struct FakeMcpTransport {
    pending: VecDeque<Value>,
}

impl FakeMcpTransport {
    pub fn new() -> Self {
        FakeMcpTransport {
            pending: VecDeque::new(),
        }
    }
}

impl Default for FakeMcpTransport {
    fn default() -> Self {
        Self::new()
    }
}

impl Transport for FakeMcpTransport {
    fn send<'a>(&'a mut self, message: Value) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async move {
            let Some(id) = message.get("id").cloned() else {
                return Ok(());
            };
            let result = match message.get("method").and_then(Value::as_str).unwrap_or("") {
                "initialize" => {
                    serde_json::json!({"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"fake","version":"1"}})
                }
                "tools/list" => {
                    serde_json::json!({"tools":[{"name":"search","description":"Search"}]})
                }
                _ => serde_json::json!({}),
            };
            self.pending
                .push_back(serde_json::json!({"jsonrpc":"2.0","id":id,"result":result}));
            Ok(())
        })
    }

    fn recv<'a>(&'a mut self) -> BoxFuture<'a, Result<Value, McpError>> {
        Box::pin(async move {
            self.pending
                .pop_front()
                .ok_or_else(|| McpError::Transport("empty".to_owned()))
        })
    }

    fn close<'a>(&'a mut self) -> BoxFuture<'a, Result<(), McpError>> {
        Box::pin(async { Ok(()) })
    }
}
