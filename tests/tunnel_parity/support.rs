//! Local fake tunnel API and bridge WebSocket used by the tunnel parity tests.
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use rcgen::{
    BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair, PKCS_ECDSA_P256_SHA256,
    PublicKeyData, SignatureAlgorithm,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{broadcast, mpsc};

pub const TUNNEL_ID: &str = "tun_test_1";
pub const TOKEN: &str = "secret-token";
pub const USER_AGENT: &str = "opentunnel-sdk/0.7.0";

#[derive(Clone, Debug)]
pub enum RelayCmd {
    Text(Value),
    Data { conn: u32, payload: Vec<u8> },
}

#[derive(Debug)]
pub enum RelayEvent {
    Control(Value),
    Data { conn: u32, payload: Vec<u8> },
    Closed,
}

pub struct FakeState {
    hostname: String,
    token: String,
    issuer: Issuer<'static, KeyPair>,
    ca_pem: String,
    pub csr: Mutex<Option<String>>,
    cert_polls: AtomicUsize,
    pub connections: AtomicUsize,
    drop_first: bool,
    cmds: broadcast::Sender<RelayCmd>,
    events: mpsc::UnboundedSender<RelayEvent>,
}

pub struct FakeServer {
    pub addr: SocketAddr,
    pub state: Arc<FakeState>,
    pub cmds: broadcast::Sender<RelayCmd>,
    pub ca_pem: String,
    pub events: mpsc::UnboundedReceiver<RelayEvent>,
}

fn fake_ca() -> (Issuer<'static, KeyPair>, String) {
    let ca_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
    let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Tunnel Test CA");
    let ca_pem = ca_params.self_signed(&ca_key).unwrap().pem();
    (Issuer::new(ca_params, ca_key), ca_pem)
}

struct CsrPublicKey(Vec<u8>);

impl PublicKeyData for CsrPublicKey {
    fn der_bytes(&self) -> &[u8] {
        &self.0
    }

    fn algorithm(&self) -> &'static SignatureAlgorithm {
        &PKCS_ECDSA_P256_SHA256
    }
}

fn der_element(data: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let tag = *data.first()?;
    let (length, offset) = match *data.get(1)? {
        byte if byte < 0x80 => (byte as usize, 2),
        0x81 => (*data.get(2)? as usize, 3),
        0x82 => (
            u16::from_be_bytes([*data.get(2)?, *data.get(3)?]) as usize,
            4,
        ),
        _ => return None,
    };
    let end = offset + length;
    if end > data.len() {
        return None;
    }
    Some((tag, &data[offset..end], &data[end..]))
}

fn csr_der(csr_pem: &str) -> Vec<u8> {
    let body: String = csr_pem
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .collect();
    base64::engine::general_purpose::STANDARD
        .decode(body)
        .unwrap()
}

pub fn csr_contains(csr_pem: &str, needle: &str) -> bool {
    let der = csr_der(csr_pem);
    let needle = needle.as_bytes();
    der.windows(needle.len()).any(|window| window == needle)
}

/// Reads the P-256 public point out of a PEM CSR to issue a matching test certificate.
fn csr_public_key(csr_pem: &str) -> Vec<u8> {
    let der = csr_der(csr_pem);
    let (tag, outer, _) = der_element(&der).unwrap();
    assert_eq!(tag, 0x30);
    let (tag, info, _) = der_element(outer).unwrap();
    assert_eq!(tag, 0x30);
    let (_, _, rest) = der_element(info).unwrap();
    let (_, _, rest) = der_element(rest).unwrap();
    let (tag, spki, _) = der_element(rest).unwrap();
    assert_eq!(tag, 0x30);
    let (_, _, rest) = der_element(spki).unwrap();
    let (tag, bits, _) = der_element(rest).unwrap();
    assert_eq!((tag, bits[0]), (0x03, 0));
    bits[1..].to_vec()
}

async fn create_tunnel(State(state): State<Arc<FakeState>>, headers: HeaderMap) -> Response {
    if headers.get("user-agent").and_then(|v| v.to_str().ok()) != Some(USER_AGENT) {
        return (StatusCode::BAD_REQUEST, "missing SDK user agent").into_response();
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "tunnel": { "id": TUNNEL_ID, "hostname": state.hostname, "state": "offline" },
            "token": state.token,
        })),
    )
        .into_response()
}

fn authorized(state: &FakeState, id: &str, headers: &HeaderMap) -> bool {
    let expected = format!("Bearer {}", state.token);
    id == TUNNEL_ID
        && headers.get("authorization").and_then(|v| v.to_str().ok()) == Some(expected.as_str())
        && headers.get("user-agent").and_then(|v| v.to_str().ok()) == Some(USER_AGENT)
}

async fn bind_certificate(
    State(state): State<Arc<FakeState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !authorized(&state, &id, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "message": "unauthorized" })),
        )
            .into_response();
    }
    let csr = body["csr"].as_str().unwrap_or("");
    if !csr.starts_with("-----BEGIN CERTIFICATE REQUEST-----") {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "message": "bad csr" })),
        )
            .into_response();
    }
    *state.csr.lock().unwrap() = Some(csr.to_owned());
    (
        StatusCode::ACCEPTED,
        Json(json!({ "id": "cert_1", "state": { "type": "issuing" } })),
    )
        .into_response()
}

async fn get_certificate(
    State(state): State<Arc<FakeState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&state, &id, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "message": "unauthorized" })),
        )
            .into_response();
    }
    state.cert_polls.fetch_add(1, Ordering::SeqCst);
    let csr = state
        .csr
        .lock()
        .unwrap()
        .clone()
        .expect("certificate requested before CSR");
    let mut leaf_params = CertificateParams::new(vec![
        state.hostname.clone(),
        format!("*.{}", state.hostname),
    ])
    .unwrap();
    leaf_params
        .distinguished_name
        .push(DnType::CommonName, &state.hostname);
    let certificate = leaf_params
        .signed_by(&CsrPublicKey(csr_public_key(&csr)), &state.issuer)
        .unwrap()
        .pem();
    let state_json = json!({
        "type": "ready",
        "certificate": certificate,
        "chain": state.ca_pem,
        "expiry": "2035-01-01T00:00:00.000Z",
    });
    (
        StatusCode::OK,
        Json(json!({ "id": "cert_1", "state": state_json })),
    )
        .into_response()
}

async fn connect_ws(
    State(state): State<Arc<FakeState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let offers_subprotocol = headers
        .get("sec-websocket-protocol")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(',').any(|part| part.trim() == "opentunnel"))
        .unwrap_or(false);
    let ua_ok = headers.get("user-agent").and_then(|v| v.to_str().ok()) == Some(USER_AGENT);
    if id != TUNNEL_ID || !offers_subprotocol || !ua_ok {
        return (StatusCode::BAD_REQUEST, "invalid bridge upgrade").into_response();
    }
    ws.protocols(["opentunnel"])
        .on_upgrade(move |socket| ws_session(state, socket))
        .into_response()
}

async fn ws_session(state: Arc<FakeState>, socket: WebSocket) {
    let conn_index = state.connections.fetch_add(1, Ordering::SeqCst);
    let (mut sink, mut stream) = socket.split();
    let mut cmds = state.cmds.subscribe();
    let attach = match tokio::time::timeout(Duration::from_secs(5), stream.next()).await {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<Value>(text.as_str()).ok(),
        _ => None,
    };
    let Some(attach) = attach else { return };
    let _ = state.events.send(RelayEvent::Control(attach.clone()));
    if attach["type"] != "attach" {
        return;
    }
    if attach["token"] != state.token.as_str() || attach["transport"] != "ws" {
        let error = json!({ "type": "attach_error", "code": "bad_token" }).to_string();
        let _ = sink.send(Message::Text(error.into())).await;
        return;
    }
    let attached = json!({
        "type": "attached",
        "session": format!("sess-{conn_index}"),
        "routes": ["@"],
        "heartbeat_ms": 15000,
        "idle_timeout_ms": 45000,
    });
    if sink
        .send(Message::Text(attached.to_string().into()))
        .await
        .is_err()
    {
        return;
    }
    if state.drop_first && conn_index == 0 {
        let _ = sink.close().await;
        let _ = state.events.send(RelayEvent::Closed);
        return;
    }
    loop {
        tokio::select! {
            cmd = cmds.recv() => match cmd {
                Ok(RelayCmd::Text(value)) => {
                    if sink.send(Message::Text(value.to_string().into())).await.is_err() {
                        return;
                    }
                }
                Ok(RelayCmd::Data { conn, payload }) => {
                    let mut frame = conn.to_be_bytes().to_vec();
                    frame.extend_from_slice(&payload);
                    if sink.send(Message::Binary(frame.into())).await.is_err() {
                        return;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => return,
            },
            message = stream.next() => match message {
                Some(Ok(Message::Text(text))) => {
                    if let Ok(value) = serde_json::from_str::<Value>(text.as_str()) {
                        if value["type"] == "attach" {
                            let error = json!({ "type": "attach_error", "code": "bad_attach" });
                            let _ = sink.send(Message::Text(error.to_string().into())).await;
                            continue;
                        }
                        let _ = state.events.send(RelayEvent::Control(value));
                    }
                }
                Some(Ok(Message::Binary(bytes))) => {
                    if bytes.len() >= 4 {
                        let conn = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
                        let _ = state.events.send(RelayEvent::Data { conn, payload: bytes[4..].to_vec() });
                    }
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                    let _ = state.events.send(RelayEvent::Closed);
                    return;
                }
                _ => {}
            }
        }
    }
}

pub async fn start_fake(drop_first: bool, hostname: &str) -> FakeServer {
    let (issuer, ca_pem) = fake_ca();
    let (cmds_tx, _) = broadcast::channel(64);
    let (events_tx, events_rx) = mpsc::unbounded_channel();
    let state = Arc::new(FakeState {
        hostname: hostname.to_owned(),
        token: TOKEN.to_owned(),
        issuer,
        ca_pem: ca_pem.clone(),
        csr: Mutex::new(None),
        cert_polls: AtomicUsize::new(0),
        connections: AtomicUsize::new(0),
        drop_first,
        cmds: cmds_tx.clone(),
        events: events_tx,
    });
    let app = Router::new()
        .route("/api/tunnel", post(create_tunnel))
        .route(
            "/api/tunnel/{id}/certificate",
            post(bind_certificate).get(get_certificate),
        )
        .route("/api/tunnel/{id}/connect", get(connect_ws))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    FakeServer {
        addr,
        state,
        cmds: cmds_tx,
        ca_pem,
        events: events_rx,
    }
}

pub async fn spawn_echo() -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buffer = [0u8; 4096];
                loop {
                    match socket.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => {
                            if socket.write_all(&buffer[..read]).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                let _ = socket.shutdown().await;
            });
        }
    });
    port
}

pub async fn expect_control(events: &mut mpsc::UnboundedReceiver<RelayEvent>, kind: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let event = tokio::time::timeout(remaining, events.recv())
            .await
            .expect("timed out waiting for bridge event")
            .expect("bridge events closed");
        if let RelayEvent::Control(value) = event
            && value["type"] == kind
        {
            return value;
        }
    }
}
