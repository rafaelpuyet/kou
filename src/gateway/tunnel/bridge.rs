//! Bridge WebSocket session: attach, heartbeats, control messages and channel dispatch.
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::{Instant, sleep};
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

use super::channel::{self, ChannelHandle, ChannelIn, ChannelOut};
use super::protocol::{
    CLIENT_VERSION, CONNECT_TIMEOUT, DEFAULT_HEARTBEAT_MS, DEFAULT_IDLE_TIMEOUT_MS, MAX_CONNS,
    SUBPROTOCOL, USER_AGENT, data_frame, now_ms, parse_data_frame, route_for_sni,
};
use super::proxy;
use super::proxy_protocol;
use super::routes::Routes;
use super::storage::Identity;

pub(crate) enum SessionEnd {
    Fatal(String),
    Retry { error: String, attached: bool },
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn ws_url(api_base: &str, id: &str) -> String {
    let base = api_base.trim_end_matches('/');
    let ws = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        base.to_owned()
    };
    format!("{ws}/api/tunnel/{id}/connect")
}

fn retry(error: impl Into<String>, attached: bool) -> SessionEnd {
    SessionEnd::Retry {
        error: error.into(),
        attached,
    }
}

/// Runs one bridge connection until it fails, drains or the task is dropped.
pub(crate) async fn run_session(
    api_base: &str,
    routes: &Routes,
    identity: &Identity,
    acceptor: Arc<RwLock<TlsAcceptor>>,
    proxy: Option<&url::Url>,
) -> SessionEnd {
    let url = ws_url(api_base, &identity.id);
    let mut request = match url.as_str().into_client_request() {
        Ok(request) => request,
        Err(error) => return retry(format!("invalid bridge URL: {error}"), false),
    };
    request.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        HeaderValue::from_static(SUBPROTOCOL),
    );
    request
        .headers_mut()
        .insert("User-Agent", HeaderValue::from_static(USER_AGENT));
    let connected =
        tokio::time::timeout(CONNECT_TIMEOUT, proxy::connect_bridge(&url, request, proxy)).await;
    let ws = match connected {
        Ok(Ok((ws, _response))) => ws,
        Ok(Err(error)) => return retry(error, false),
        Err(_) => return retry("bridge connect timed out", false),
    };
    let (mut sink, mut stream) = ws.split();

    let (ctrl_tx, mut ctrl_rx) = mpsc::unbounded_channel::<Value>();
    let (data_tx, mut data_rx) = mpsc::channel::<channel::DataFrame>(64);
    let writer = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                control = ctrl_rx.recv() => {
                    let Some(value) = control else { break };
                    if sink.send(Message::Text(value.to_string().into())).await.is_err() {
                        break;
                    }
                }
                frame = data_rx.recv() => {
                    let Some((conn, payload)) = frame else { break };
                    let frame = data_frame(conn, &payload);
                    if sink.send(Message::Binary(frame.into())).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
    let _writer = AbortOnDrop(writer);

    let _ = ctrl_tx.send(json!({
        "type": "attach",
        "token": identity.token,
        "transport": "ws",
        "routes": routes.keys().cloned().collect::<Vec<_>>(),
        "client": { "version": CLIENT_VERSION, "max_conns": MAX_CONNS },
    }));

    let mut channels: JoinSet<u32> = JoinSet::new();
    let mut handles: HashMap<u32, ChannelHandle> = HashMap::new();
    let mut attached = false;
    let mut heartbeat_ms = DEFAULT_HEARTBEAT_MS;
    let mut idle_timeout_ms = DEFAULT_IDLE_TIMEOUT_MS;
    let mut last_received = Instant::now();
    let heartbeat = sleep(Duration::from_secs(86_400));
    tokio::pin!(heartbeat);
    let attach_deadline = sleep(CONNECT_TIMEOUT);
    tokio::pin!(attach_deadline);

    loop {
        let end = tokio::select! {
            biased;
            _ = &mut attach_deadline, if !attached => {
                break retry("bridge attach timed out", false);
            }
            _ = &mut heartbeat, if attached => {
                if last_received.elapsed() > Duration::from_millis(idle_timeout_ms) {
                    break retry("bridge idle timeout", true);
                }
                let _ = ctrl_tx.send(json!({ "type": "ping", "time_sent": now_ms() }));
                heartbeat.as_mut().reset(
                    Instant::now() + Duration::from_millis(heartbeat_ms.max(1_000)),
                );
                continue;
            }
            finished = channels.join_next(), if !channels.is_empty() => {
                if let Some(Ok(conn)) = finished {
                    handles.remove(&conn);
                }
                continue;
            }
            message = stream.next() => message,
        };
        let message = match end {
            Some(Ok(message)) => message,
            Some(Err(error)) => break retry(format!("bridge error: {error}"), attached),
            None => break retry("bridge closed", attached),
        };
        match message {
            Message::Text(text) => {
                last_received = Instant::now();
                let Ok(value) = serde_json::from_str::<Value>(text.as_str()) else {
                    continue;
                };
                let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
                if !attached {
                    match kind {
                        "attached" => {
                            attached = true;
                            heartbeat_ms = value
                                .get("heartbeat_ms")
                                .and_then(Value::as_u64)
                                .unwrap_or(DEFAULT_HEARTBEAT_MS)
                                .max(1_000);
                            idle_timeout_ms = value
                                .get("idle_timeout_ms")
                                .and_then(Value::as_u64)
                                .unwrap_or(DEFAULT_IDLE_TIMEOUT_MS)
                                .max(5_000);
                            heartbeat
                                .as_mut()
                                .reset(Instant::now() + Duration::from_millis(heartbeat_ms));
                            crate::util::logger::debug(format!(
                                "[push] OpenTunnel bridge attached: session {}",
                                value.get("session").and_then(Value::as_str).unwrap_or("")
                            ));
                        }
                        "attach_error" => {
                            let code = value
                                .get("code")
                                .and_then(Value::as_str)
                                .unwrap_or("unknown");
                            if code == "bad_token" || code == "cert_not_ready" {
                                break SessionEnd::Fatal(format!("Bridge attach failed: {code}"));
                            }
                            break retry(format!("attach failed: {code}"), false);
                        }
                        _ => {}
                    }
                    continue;
                }
                match kind {
                    "open" => {
                        let conn = value.get("conn").and_then(Value::as_u64).unwrap_or(0) as u32;
                        let sni = value.get("sni").and_then(Value::as_str).unwrap_or("");
                        let peer = value.get("peer").and_then(Value::as_str).unwrap_or("");
                        let route = route_for_sni(sni, &identity.hostname);
                        let target = route.as_deref().and_then(|name| routes.get(name));
                        let Some(target) = target else {
                            let _ = ctrl_tx.send(json!({
                                "type": "reset", "conn": conn, "code": "unknown_route"
                            }));
                            continue;
                        };
                        if handles.len() >= MAX_CONNS {
                            let _ = ctrl_tx.send(json!({
                                "type": "reset", "conn": conn, "code": "too_many_connections"
                            }));
                            continue;
                        }
                        let preamble = target
                            .proxy_protocol
                            .map(|protocol| proxy_protocol::header(protocol, peer, sni));
                        let target = target.clone();
                        handles.remove(&conn);
                        let (handle, rx, kill) = ChannelHandle::new();
                        handles.insert(conn, handle);
                        let out = ChannelOut {
                            ctrl: ctrl_tx.clone(),
                            data: data_tx.clone(),
                        };
                        let acceptor = acceptor
                            .read()
                            .map(|guard| guard.clone())
                            .unwrap_or_else(|poisoned| poisoned.into_inner().clone());
                        channels.spawn(async move {
                            channel::run_channel(conn, target, acceptor, rx, kill, out, preamble)
                                .await;
                            conn
                        });
                    }
                    "end" => {
                        let conn = value.get("conn").and_then(Value::as_u64).unwrap_or(0) as u32;
                        if let Some(handle) = handles.get(&conn) {
                            let _ = handle.tx.try_send(ChannelIn::End);
                        }
                    }
                    "reset" => {
                        let conn = value.get("conn").and_then(Value::as_u64).unwrap_or(0) as u32;
                        handles.remove(&conn);
                    }
                    "ping" => {
                        let time_sent = value.get("time_sent").cloned().unwrap_or(Value::Null);
                        let _ = ctrl_tx.send(json!({ "type": "pong", "time_sent": time_sent }));
                    }
                    "drain" => {
                        let reason = value
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("unspecified");
                        break retry(format!("server draining: {reason}"), true);
                    }
                    _ => {}
                }
            }
            Message::Binary(bytes) => {
                last_received = Instant::now();
                let Some((conn, payload)) = parse_data_frame(&bytes) else {
                    continue;
                };
                if payload.is_empty() {
                    continue;
                }
                let Some(handle) = handles.get(&conn) else {
                    continue;
                };
                if handle
                    .tx
                    .try_send(ChannelIn::Data(payload.to_vec()))
                    .is_err()
                {
                    handles.remove(&conn);
                    let _ = ctrl_tx.send(json!({
                        "type": "reset", "conn": conn, "code": "upstream_io_error"
                    }));
                }
            }
            Message::Close(_) => break retry("bridge closed", attached),
            _ => {}
        }
    }
}
