#![allow(dead_code)]
// Shared helpers for the gateway approval and push tests.
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use base64::Engine;
use futures_util::future::BoxFuture;
use http_body_util::BodyExt;
use kou::gateway::devices::{DeviceStore, StoreTokens, now_ms};
use kou::gateway::event_store::EventStore;
use kou::gateway::push::notify::{RelayIdentity, RelayTransport};
use kou::gateway::{
    CallRegistry, DefaultCallPipeline, GatewayState, PairOutcome, TicketStore, TurnRequest,
    TurnRunner, build_router,
};
use kou::session::SessionStore;
use serde_json::Value;
use tempfile::TempDir;
use tower::ServiceExt;

pub struct Rig {
    pub state: Arc<GatewayState>,
    pub token: String,
    pub device_id: String,
    pub events: Arc<EventStore>,
    pub sessions: Arc<SessionStore>,
    pub devices: Arc<DeviceStore>,
    pub dir: TempDir,
}

pub fn new_rig(pubkey: Option<&str>, runner: Option<Arc<dyn TurnRunner>>) -> Rig {
    let devices = Arc::new(DeviceStore::in_memory().unwrap());
    let now = now_ms();
    let code = devices.new_pair_code(now).unwrap();
    let PairOutcome::Paired(paired) = devices
        .redeem(&code, "Phone", pubkey, now, kou::gateway::MAX_DEVICES)
        .unwrap()
    else {
        panic!("expected a paired device")
    };
    let device_id = paired.device.id.clone();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let sessions = Arc::new(SessionStore::in_memory().unwrap());
    sessions.ensure_sessions().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: Some("Home".to_owned()),
        devices: Arc::new(StoreTokens(devices.clone())),
        tickets: TicketStore::default(),
        host_admin_token: None,
        pairing: None,
        device_admin: None,
        events: Some(events.clone()),
        sessions: Some(sessions.clone()),
        model_profiles: vec!["default".to_owned()],
        turn_runner: runner,
        data_dir: Some(dir.path().to_path_buf()),
        cwd: Some(dir.path().to_path_buf()),
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    });
    Rig {
        state,
        token: paired.token,
        device_id,
        events,
        sessions,
        devices,
        dir,
    }
}

pub fn without_data_dir(rig: &Rig) -> Arc<GatewayState> {
    Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: Some("Home".to_owned()),
        devices: Arc::new(StoreTokens(rig.devices.clone())),
        tickets: TicketStore::default(),
        host_admin_token: None,
        pairing: None,
        device_admin: None,
        events: Some(rig.events.clone()),
        sessions: Some(rig.sessions.clone()),
        model_profiles: vec!["default".to_owned()],
        turn_runner: None,
        data_dir: None,
        cwd: None,
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

pub async fn raw_call(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    token: Option<&str>,
    content_type: Option<&str>,
    body: Vec<u8>,
) -> (StatusCode, Vec<u8>) {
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
    let bytes = response
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec();
    (status, bytes)
}

pub async fn call(
    state: Arc<GatewayState>,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: &str,
) -> (StatusCode, Value) {
    let (status, bytes) = raw_call(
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

pub async fn until(mut ready: impl FnMut() -> bool) {
    for _ in 0..300 {
        if ready() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("condition did not happen in time");
}

pub fn base64_standard(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub struct RecordingRunner {
    pub texts: Mutex<Vec<String>>,
}

impl RecordingRunner {
    pub fn new() -> Arc<Self> {
        Arc::new(RecordingRunner {
            texts: Mutex::new(Vec::new()),
        })
    }
    pub fn texts(&self) -> Vec<String> {
        self.texts.lock().unwrap().clone()
    }
}

impl TurnRunner for RecordingRunner {
    fn run<'a>(&'a self, turn: TurnRequest) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            self.texts.lock().unwrap().push(turn.text);
        })
    }
}

pub struct GateRunner {
    pub calls: Mutex<Vec<String>>,
    pub gate: Arc<tokio::sync::Semaphore>,
    pub block_first: AtomicBool,
}

impl GateRunner {
    pub fn new() -> Arc<Self> {
        Arc::new(GateRunner {
            calls: Mutex::new(Vec::new()),
            gate: Arc::new(tokio::sync::Semaphore::new(0)),
            block_first: AtomicBool::new(true),
        })
    }
    pub fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

impl TurnRunner for GateRunner {
    fn run<'a>(&'a self, turn: TurnRequest) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            let index = {
                let mut calls = self.calls.lock().unwrap();
                calls.push(turn.text);
                calls.len() - 1
            };
            if index == 0 && self.block_first.load(Ordering::SeqCst) {
                let permit = self.gate.acquire().await.unwrap();
                permit.forget();
            }
        })
    }
}

#[derive(Clone, Debug)]
pub enum RelayCall {
    CreateInstance,
    PutDevice {
        token: String,
        public_key: String,
    },
    DeleteDevice {
        relay_device_id: String,
    },
    Wake {
        relay_device_id: String,
        reference: String,
        boxed: String,
    },
}

pub struct FakeRelay {
    pub calls: Mutex<Vec<RelayCall>>,
}

impl FakeRelay {
    pub fn new() -> Arc<Self> {
        Arc::new(FakeRelay {
            calls: Mutex::new(Vec::new()),
        })
    }
    pub fn calls(&self) -> Vec<RelayCall> {
        self.calls.lock().unwrap().clone()
    }
}

impl RelayTransport for FakeRelay {
    fn create_instance(&self) -> BoxFuture<'_, Result<RelayIdentity, String>> {
        self.calls.lock().unwrap().push(RelayCall::CreateInstance);
        Box::pin(async {
            Ok(RelayIdentity {
                id: "relay-instance".to_owned(),
                secret: "relay-secret".to_owned(),
            })
        })
    }
    fn put_device<'a>(
        &'a self,
        _: &'a RelayIdentity,
        _: &'a str,
        token: &'a str,
        public_key: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        self.calls.lock().unwrap().push(RelayCall::PutDevice {
            token: token.to_owned(),
            public_key: public_key.to_owned(),
        });
        Box::pin(async { Ok(()) })
    }
    fn delete_device<'a>(
        &'a self,
        _: &'a RelayIdentity,
        relay_device_id: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        self.calls.lock().unwrap().push(RelayCall::DeleteDevice {
            relay_device_id: relay_device_id.to_owned(),
        });
        Box::pin(async { Ok(()) })
    }
    fn wake<'a>(
        &'a self,
        _: &'a RelayIdentity,
        relay_device_id: &'a str,
        reference: &'a str,
        boxed: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        self.calls.lock().unwrap().push(RelayCall::Wake {
            relay_device_id: relay_device_id.to_owned(),
            reference: reference.to_owned(),
            boxed: boxed.to_owned(),
        });
        Box::pin(async { Ok(()) })
    }
}
