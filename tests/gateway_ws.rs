// Live WebSockets: call and browser upgrades authenticate before upgrading, carry call
// events and audio, and report call state over HTTP.
use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use kou::gateway::{CallRegistry, DefaultCallPipeline, GatewayState, TicketStore, build_router};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const TOKEN: &str = "device-token";
const OTHER: &str = "other-device";

fn state() -> Arc<GatewayState> {
    Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: None,
        devices: Arc::new(HashSet::from([TOKEN.to_owned(), OTHER.to_owned()])),
        tickets: TicketStore::default(),
        host_admin_token: None,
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

async fn serve(state: Arc<GatewayState>) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, build_router(state)).await;
    });
    addr
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn request(
    addr: SocketAddr,
    path: &str,
    token: Option<&str>,
) -> tokio_tungstenite::tungstenite::http::Request<()> {
    let mut request = format!("ws://{addr}{path}").into_client_request().unwrap();
    if let Some(token) = token {
        request
            .headers_mut()
            .insert("Authorization", format!("Bearer {token}").parse().unwrap());
    }
    request
}

async fn connect(addr: SocketAddr, path: &str, token: Option<&str>) -> Result<Socket, u16> {
    match connect_async(request(addr, path, token)).await {
        Ok((socket, _)) => Ok(socket),
        Err(WsError::Http(response)) => Err(response.status().as_u16()),
        Err(error) => panic!("websocket failed: {error}"),
    }
}

async fn ticket(addr: SocketAddr, scope: &str) -> String {
    let response = reqwest::Client::new()
        .post(format!("http://{addr}/ticket"))
        .bearer_auth(TOKEN)
        .json(&json!({ "scope": scope }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    body["ticket"].as_str().unwrap().to_owned()
}

async fn call_status(addr: SocketAddr, token: Option<&str>) -> (u16, Value) {
    let mut request = reqwest::Client::new().get(format!("http://{addr}/call/status"));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    let body = response.json().await.unwrap_or(Value::Null);
    (status, body)
}

async fn next_message(socket: &mut Socket) -> Message {
    tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .expect("timed out waiting for a socket frame")
        .expect("socket closed")
        .expect("socket error")
}

async fn next_json(socket: &mut Socket) -> Value {
    loop {
        match next_message(socket).await {
            Message::Text(text) => return serde_json::from_str(text.as_str()).unwrap(),
            Message::Ping(_) | Message::Pong(_) => continue,
            other => panic!("expected JSON, got {other:?}"),
        }
    }
}

async fn wait_event(socket: &mut Socket, kind: &str) -> Value {
    for _ in 0..20 {
        let event = next_json(socket).await;
        if event["type"] == kind {
            return event;
        }
    }
    panic!("event {kind} was not received");
}

async fn wait_pong(socket: &mut Socket, payload: &[u8]) {
    for _ in 0..20 {
        match next_message(socket).await {
            Message::Pong(data) => {
                assert_eq!(data.as_ref(), payload);
                return;
            }
            Message::Close(frame) => panic!("socket closed before pong: {frame:?}"),
            _ => continue,
        }
    }
    panic!("pong was not received");
}

async fn wait_available(addr: SocketAddr) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let (status, body) = call_status(addr, Some(TOKEN)).await;
        if status == 200 && body["available"] == true {
            return body;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "call did not become available: {body}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn live_sockets_require_a_credential_and_the_right_ticket_scope() {
    let addr = serve(state()).await;

    assert_eq!(connect(addr, "/call/live", None).await.err(), Some(401));
    assert_eq!(
        connect(addr, "/call/live", Some("wrong")).await.err(),
        Some(401)
    );
    assert_eq!(connect(addr, "/browser/live", None).await.err(), Some(401));
    assert_eq!(
        connect(addr, "/browser/live", Some("wrong")).await.err(),
        Some(401)
    );

    let wrong = ticket(addr, "browser-live").await;
    assert_eq!(
        connect(addr, &format!("/call/live?ticket={wrong}"), None)
            .await
            .err(),
        Some(401)
    );
    let wrong = ticket(addr, "call-live").await;
    assert_eq!(
        connect(addr, &format!("/browser/live?ticket={wrong}"), None)
            .await
            .err(),
        Some(401)
    );

    let (status, _) = call_status(addr, None).await;
    assert_eq!(status, 401);
    let (status, body) = call_status(addr, Some(TOKEN)).await;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        json!({ "available": true, "busy": false, "ringing": false })
    );
}

#[tokio::test]
async fn a_call_socket_reports_ready_accepts_audio_and_reflects_client_events() {
    let addr = serve(state()).await;
    let ticket = ticket(addr, "call-live").await;
    let path = format!("/call/live?ticket={ticket}&sessionId=kou");
    let mut ws = connect(addr, &path, None).await.unwrap();
    let ready = wait_event(&mut ws, "ready").await;
    assert_eq!(ready["listening"], false);
    assert_eq!(ready["voiceReady"], true);
    assert_eq!(ready["sampleRate"], 16_000);
    assert_eq!(ready["frameMs"], 32);
    let call_id = ready["callId"].as_str().unwrap().to_owned();
    assert!(call_id.starts_with("call-"));
    assert!(ready.get("turns").is_none());

    assert_eq!(
        connect(addr, &path, None).await.err(),
        Some(401),
        "a ticket is single use"
    );

    ws.send(Message::Ping(vec![1, 2, 3].into())).await.unwrap();
    wait_pong(&mut ws, &[1, 2, 3]).await;

    ws.send(Message::Binary(vec![0u8; 1024].into()))
        .await
        .unwrap();
    let error = wait_event(&mut ws, "error").await;
    assert!(error["message"].as_str().unwrap().contains("not available"));

    ws.send(Message::Text(
        json!({"type": "interrupt"}).to_string().into(),
    ))
    .await
    .unwrap();
    let interrupted = wait_event(&mut ws, "interrupted").await;
    assert_eq!(interrupted["type"], "interrupted");

    ws.send(Message::Text(json!({"type": "mute"}).to_string().into()))
        .await
        .unwrap();
    ws.send(Message::Binary(vec![0u8; 1024].into()))
        .await
        .unwrap();
    ws.send(Message::Text("not json".to_owned().into()))
        .await
        .unwrap();
    ws.send(Message::Ping(vec![9].into())).await.unwrap();
    wait_pong(&mut ws, &[9]).await;

    let (status, body) = call_status(addr, Some(TOKEN)).await;
    assert_eq!(status, 200);
    assert_eq!(body["busy"], true);
    assert_eq!(body["available"], false);
    assert_eq!(body["ringing"], false);
    assert_eq!(body["callId"], call_id);
}

#[tokio::test]
async fn a_resumable_call_returns_to_the_same_device_and_a_finished_call_is_gone() {
    let addr = serve(state()).await;
    let mut ws = connect(addr, "/call/live?resumable=1", Some(TOKEN))
        .await
        .unwrap();
    let ready = wait_event(&mut ws, "ready").await;
    let call_id = ready["callId"].as_str().unwrap().to_owned();

    assert_eq!(
        connect(addr, "/call/live", Some(OTHER)).await.err(),
        Some(409)
    );
    drop(ws);

    assert_eq!(
        connect(addr, &format!("/call/live?resume={call_id}"), Some(OTHER))
            .await
            .err(),
        Some(410)
    );
    let mut resumed = connect(addr, &format!("/call/live?resume={call_id}"), Some(TOKEN))
        .await
        .unwrap();
    let ready = wait_event(&mut resumed, "ready").await;
    assert_eq!(ready["callId"], call_id);
    assert_eq!(ready["turns"], json!([]));

    resumed.close(None).await.unwrap();
    assert_eq!(
        wait_available(addr).await,
        json!({ "available": true, "busy": false, "ringing": false })
    );
    assert_eq!(
        connect(addr, &format!("/call/live?resume={call_id}"), Some(TOKEN))
            .await
            .err(),
        Some(410)
    );
}

#[tokio::test]
async fn browser_live_authenticates_and_rejects_an_inactive_handoff() {
    let addr = serve(state()).await;
    let ticket = ticket(addr, "browser-live").await;
    let path = format!("/browser/live?id=handoff-1&ticket={ticket}");
    let mut ws = connect(addr, &path, None).await.unwrap();
    let event = next_json(&mut ws).await;
    assert_eq!(event["type"], "error");
    assert_eq!(event["message"], "This request is no longer active.");
    match next_message(&mut ws).await {
        Message::Close(Some(frame)) => {
            assert_eq!(u16::from(frame.code), 1008);
        }
        other => panic!("expected close, got {other:?}"),
    }
    assert_eq!(
        connect(addr, &path, None).await.err(),
        Some(401),
        "a browser ticket is single use"
    );
}
