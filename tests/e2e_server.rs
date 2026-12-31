// End-to-end client flow against the real server binary with a local model endpoint.
#[path = "e2e_support.rs"]
mod support;

use std::fs;
use std::path::Path;
use std::time::Duration;

use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, Method, StatusCode};
use serde_json::{Value, json};
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

use support::{
    Api, FAKE_API_KEY, FAKE_MODEL, FAKE_REPLY, ServerProcess, call_json, e2e_env, free_port,
    history_has, run_kou, sessions_contain, start_fake_llm, text_of, write_workspace,
};

async fn collect_turn_events(
    client: &Client,
    base: &str,
    token: &str,
    since: i64,
    epoch: &str,
) -> (Vec<Value>, i64) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
    let mut cursor = since;
    let mut collected = Vec::new();
    loop {
        assert!(
            tokio::time::Instant::now() < deadline,
            "turn timed out at {cursor}: {collected:?}"
        );
        let query = format!("/pending?since={cursor}&epoch={epoch}&wait=1000");
        let (status, page) = call_json(
            client,
            Method::GET,
            &format!("{base}{query}"),
            Some(token),
            None,
        )
        .await;
        assert_eq!(status, 200, "pending failed: {page}");
        assert_eq!(page["epoch"].as_str(), Some(epoch), "epoch changed: {page}");
        if let Some(events) = page["events"].as_array() {
            collected.extend(events.iter().cloned());
        }
        if let Some(next) = page["cursor"].as_i64() {
            cursor = next;
        }
        if let Some(error) = collected.iter().find(|event| event["kind"] == "error") {
            panic!("turn failed: {error}");
        }
        let replied = collected
            .iter()
            .any(|e| e["kind"] == "message" && e["text"].as_str() == Some(FAKE_REPLY));
        let done = collected
            .iter()
            .any(|e| e["kind"] == "turn-status" && e["state"] == "done");
        if replied && done {
            return (collected, cursor);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn exercise_call_live(base: &str, ticket: &str) {
    let host = base.strip_prefix("http://").unwrap_or(base);
    let url = format!("ws://{host}/call/live?ticket={ticket}&resumable=1");
    let (mut socket, _) = timeout(Duration::from_secs(5), connect_async(url.as_str()))
        .await
        .expect("websocket connect timed out")
        .expect("websocket connect failed");
    let frame = timeout(Duration::from_secs(5), socket.next())
        .await
        .expect("ready timed out")
        .expect("socket closed before ready")
        .expect("websocket error");
    let ready: Value = match frame {
        Message::Text(text) => serde_json::from_str(text.as_str()).expect("ready json"),
        other => panic!("expected ready text frame, got {other:?}"),
    };
    assert_eq!(ready["type"], "ready");
    assert_eq!(ready["sampleRate"], 16_000);
    assert_eq!(ready["frameMs"], 32);
    assert!(ready["callId"].as_str().is_some_and(|id| !id.is_empty()));

    socket
        .send(Message::Binary(vec![0u8; 1024].into()))
        .await
        .expect("send pcm");
    socket
        .send(Message::Ping(vec![1, 2, 3].into()))
        .await
        .expect("send ping");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    loop {
        let remaining = deadline
            .checked_duration_since(tokio::time::Instant::now())
            .unwrap_or_default();
        let frame = timeout(remaining, socket.next())
            .await
            .expect("pong timed out")
            .expect("socket closed before pong")
            .expect("websocket error");
        match frame {
            Message::Pong(payload) => {
                assert_eq!(payload.as_ref(), &[1, 2, 3]);
                break;
            }
            Message::Close(frame) => panic!("call socket closed early: {frame:?}"),
            _ => {}
        }
    }
    let _ = socket.close(None).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn real_server_serves_the_client_flow_and_survives_restart() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    let fake = start_fake_llm().await;
    let envs = e2e_env(&fake.base_url);
    let port = free_port();
    write_workspace(cwd, port, &fake.base_url);

    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap();
    let mut server = ServerProcess::spawn(cwd, port, &envs).expect("spawn server");
    let health = server
        .wait_healthy(&client, Duration::from_secs(20))
        .await
        .unwrap_or_else(|e| panic!("server did not become healthy: {e}"));
    let base = server.base_url.clone();

    let pair_output = run_kou(cwd, &["pair"], &envs).expect("kou pair");
    let code = pair_output
        .split_once("Code: ")
        .and_then(|(_, rest)| rest.lines().next())
        .expect("pair code line")
        .trim()
        .to_owned();
    assert_eq!(
        code.len(),
        8,
        "pair code must be eight characters: {pair_output}"
    );
    assert_eq!(health["ok"], true);
    assert_eq!(health["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(health["minAndroidVersionCode"], 1055);
    let instance_id = health["instanceId"]
        .as_str()
        .expect("instanceId")
        .to_owned();
    assert!(!instance_id.is_empty());

    let (status, _) = call_json(&client, Method::GET, &format!("{base}/devices"), None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED.as_u16());
    let public_key = base64::engine::general_purpose::STANDARD.encode([7u8; 32]);
    let pair_body = json!({ "code": code, "name": "E2E Phone", "publicKey": public_key });
    let (status, paired) = call_json(
        &client,
        Method::POST,
        &format!("{base}/pair"),
        None,
        Some(&pair_body),
    )
    .await;
    assert_eq!(status, 200, "pair failed: {paired}");
    let token = paired["token"].as_str().expect("device token").to_owned();
    let device_id = paired["device"]["id"]
        .as_str()
        .expect("device id")
        .to_owned();
    assert_eq!(paired["device"]["name"], "E2E Phone");
    assert_eq!(paired["device"]["hasKey"], true);
    assert_eq!(paired["device"]["revoked"], false);
    assert_eq!(paired["instanceId"].as_str(), Some(instance_id.as_str()));
    let api = Api {
        client: &client,
        base: base.clone(),
        token,
    };

    let (status, devices) = api.get("/devices").await;
    assert_eq!(status, 200);
    assert_eq!(devices["selfId"].as_str(), Some(device_id.as_str()));
    assert!(
        devices["devices"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["id"].as_str() == Some(device_id.as_str()) && d["hasKey"] == true)
    );
    let cli_devices = run_kou(cwd, &["devices", "list"], &envs).expect("kou devices list");
    assert!(
        cli_devices.contains(&device_id)
            && cli_devices.contains("E2E Phone")
            && cli_devices.contains("active"),
        "devices list missing paired device: {cli_devices}"
    );

    let (status, ticket_body) = api.post("/ticket", json!({ "scope": "view-media" })).await;
    assert_eq!(status, 200);
    let view_ticket = ticket_body["ticket"]
        .as_str()
        .expect("view ticket")
        .to_owned();
    let preview_path = cwd.join("preview.png");
    let preview_bytes = b"\x89PNG\r\n\x1a\npreview-e2e".to_vec();
    fs::write(&preview_path, &preview_bytes).unwrap();
    let preview_text = preview_path.to_string_lossy().into_owned();
    let view = format!("{base}/view/media");
    let query = [
        ("path", preview_text.as_str()),
        ("ticket", view_ticket.as_str()),
    ];
    let response = client.get(&view).query(&query).send().await.unwrap();
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(response.headers().get("content-type").unwrap(), "image/png");
    assert_eq!(
        &response.bytes().await.unwrap()[..],
        preview_bytes.as_slice()
    );
    let response = client
        .get(&view)
        .query(&[("path", preview_text.as_str())])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 401);
    let (status, initial) = api.get("/pending?since=0").await;
    assert_eq!(status, 200);
    assert!(initial["events"].is_array());
    let mut cursor = initial["cursor"].as_i64().expect("pending cursor");
    let epoch = initial["epoch"].as_str().expect("pending epoch").to_owned();
    assert!(!epoch.is_empty());
    let delivery_id = "a".repeat(32);
    let message = json!({ "text": "hola", "deliveryId": delivery_id });
    let (status, queued) = api.post("/message", message.clone()).await;
    assert_eq!(status, 202, "message not accepted: {queued}");
    assert_eq!(queued["ok"], true);
    let (events, next_cursor) =
        collect_turn_events(&client, &base, &api.token, cursor, &epoch).await;
    cursor = next_cursor;
    assert!(
        events
            .iter()
            .any(|e| e["kind"] == "user" && e["text"] == "hola")
    );
    assert!(
        events
            .iter()
            .any(|e| e["kind"] == "message" && e["text"].as_str() == Some(FAKE_REPLY))
    );
    assert!(
        events
            .iter()
            .any(|e| e["kind"] == "turn-status" && e["state"] == "done")
    );
    let chat_requests = fake.state.chat_requests();
    assert!(
        !chat_requests.is_empty(),
        "fake model received no chat request"
    );
    let first = &chat_requests[0];
    assert_eq!(first.path, "/v1/chat/completions");
    assert_eq!(first.authorization, format!("Bearer {FAKE_API_KEY}"));
    assert_eq!(first.body["model"].as_str(), Some(FAKE_MODEL));
    assert_eq!(first.body["stream"], true);
    let prompt_messages = first.body["messages"].as_array().expect("request messages");
    assert!(
        prompt_messages
            .iter()
            .any(|m| m["role"] == "user" && text_of(&m["content"]).contains("hola")),
        "user prompt missing from model request: {prompt_messages:?}"
    );
    let (status, history) = api.get("/history?limit=10").await;
    assert_eq!(status, 200);
    assert!(
        history_has(&history, "user", "hola"),
        "history missing user message: {history}"
    );
    assert!(
        history_has(&history, "assistant", FAKE_REPLY),
        "history missing reply: {history}"
    );
    let requests_before_retry = fake.state.chat_requests().len();
    let (status, repeated) = api.post("/message", message).await;
    assert_eq!(
        status, 202,
        "duplicate delivery not acknowledged: {repeated}"
    );
    assert_eq!(repeated["ok"], true);
    let conflict_body = json!({ "text": "otro", "deliveryId": delivery_id });
    let (status, conflict) = api.post("/message", conflict_body).await;
    assert_eq!(status, 409, "conflicting delivery not rejected: {conflict}");
    assert_eq!(conflict["error"], "delivery_id_conflict");
    let (status, quiet) = api
        .get(&format!("/pending?since={cursor}&epoch={epoch}&wait=300"))
        .await;
    assert_eq!(status, 200);
    let extra_events = quiet["events"].as_array().cloned().unwrap_or_default();
    assert!(
        !extra_events.iter().any(|e| e["kind"] == "user"),
        "duplicate event: {extra_events:?}"
    );
    if let Some(next) = quiet["cursor"].as_i64() {
        cursor = next;
    }
    assert_eq!(
        fake.state.chat_requests().len(),
        requests_before_retry,
        "duplicate or conflicting message ran another model turn"
    );
    let upload_delivery = "b".repeat(32);
    let payload = b"nota de prueba para el inbox\n";
    let upload_path = format!("/upload?name=nota.txt&caption=adjunto&deliveryId={upload_delivery}");
    let (upload_status, uploaded) = api.upload_bytes(&upload_path, "text/plain", payload).await;
    assert_eq!(upload_status, 202, "upload failed: {uploaded}");
    assert_eq!(uploaded["ok"], true);
    let file_path = uploaded["path"].as_str().expect("upload path").to_owned();
    assert!(
        file_path.contains("inbox") && file_path.ends_with("-nota.txt"),
        "unexpected upload path: {file_path}"
    );
    assert!(Path::new(&file_path).starts_with(cwd.join("data").join("inbox")));
    assert_eq!(fs::read(&file_path).unwrap(), payload);
    let media_url = format!("{base}{}", uploaded["media"].as_str().expect("media link"));
    let response = client
        .get(&media_url)
        .bearer_auth(&api.token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(
        response.headers().get("content-type").unwrap(),
        "text/plain; charset=utf-8"
    );
    assert_eq!(&response.bytes().await.unwrap()[..], payload.as_slice());
    let response = client.get(&media_url).send().await.unwrap();
    assert_eq!(response.status().as_u16(), 401);
    let (upload_events, next_cursor) =
        collect_turn_events(&client, &base, &api.token, cursor, &epoch).await;
    cursor = next_cursor;
    let uploaded_event = upload_events
        .iter()
        .find(|e| e["kind"] == "user" && e["text"] == "adjunto")
        .unwrap_or_else(|| panic!("upload user event missing: {upload_events:?}"));
    assert_eq!(
        uploaded_event["attachment"]["path"].as_str(),
        Some(file_path.as_str())
    );
    assert_eq!(
        uploaded_event["attachment"]["mime"].as_str(),
        Some("text/plain")
    );
    assert!(
        upload_events
            .iter()
            .any(|e| e["kind"] == "message" && e["text"].as_str() == Some(FAKE_REPLY))
    );
    let chat_requests = fake.state.chat_requests();
    assert!(chat_requests.len() >= 2, "upload did not run a model turn");
    let upload_messages = chat_requests.last().unwrap().body["messages"]
        .as_array()
        .unwrap();
    assert!(
        upload_messages.iter().any(|m| {
            let text = text_of(&m["content"]);
            m["role"] == "user" && text.contains("adjunto") && text.contains(&file_path)
        }),
        "upload turn did not send the file path and caption: {upload_messages:?}"
    );
    let (status, history) = api.get("/history?limit=10").await;
    assert_eq!(status, 200);
    assert!(
        history["messages"].as_array().unwrap().iter().any(|m| {
            m["kind"] == "user"
                && m["text"] == "adjunto"
                && m["attachment"]["path"].as_str() == Some(file_path.as_str())
        }),
        "upload missing from history: {history}"
    );
    let upload_requests_before_retry = fake.state.chat_requests().len();
    let (retry_status, repeated_upload) =
        api.upload_bytes(&upload_path, "text/plain", payload).await;
    assert_eq!(retry_status, 202);
    assert_eq!(
        repeated_upload["path"].as_str(),
        Some(file_path.as_str()),
        "duplicate upload changed its receipt: {repeated_upload}"
    );
    let (_, quiet) = api
        .get(&format!("/pending?since={cursor}&epoch={epoch}&wait=300"))
        .await;
    assert!(
        !quiet["events"]
            .as_array()
            .is_some_and(|items| items.iter().any(|e| e["kind"] == "user")),
        "duplicate upload created another user event: {quiet}"
    );
    assert_eq!(
        fake.state.chat_requests().len(),
        upload_requests_before_retry,
        "duplicate upload ran another model turn"
    );

    let (status, sessions) = api.get("/sessions").await;
    assert_eq!(status, 200);
    let default_id = sessions["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["default"] == true)
        .and_then(|s| s["id"].as_str())
        .expect("default session")
        .to_owned();
    let (status, created) = api
        .post("/sessions", json!({ "name": "Project E2E" }))
        .await;
    assert_eq!(status, 201, "session creation failed: {created}");
    let project_id = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_owned();
    assert_eq!(created["session"]["name"], "Project E2E");
    assert_eq!(created["session"]["default"], false);
    let (_, listed) = api.get("/sessions").await;
    assert!(sessions_contain(&listed, &project_id));
    let (status, deleted) = api
        .post("/sessions/delete", json!({ "id": project_id }))
        .await;
    assert_eq!(status, 200, "session delete failed: {deleted}");
    assert_eq!(deleted["deleted"].as_str(), Some(project_id.as_str()));
    assert_eq!(deleted["defaultId"].as_str(), Some(default_id.as_str()));
    let (_, listed) = api.get("/sessions").await;
    assert!(!sessions_contain(&listed, &project_id));
    let (status, trash) = api.get("/sessions/deleted").await;
    assert_eq!(status, 200);
    let deleted_item = trash["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"].as_str() == Some(project_id.as_str()))
        .unwrap_or_else(|| panic!("deleted session not listed: {trash}"));
    assert_eq!(deleted_item["name"], "Project E2E");
    assert!(deleted_item["deletedAt"].is_string() && deleted_item["purgeAt"].is_string());
    let (status, restored) = api
        .post("/sessions/restore", json!({ "id": project_id }))
        .await;
    assert_eq!(status, 200, "session restore failed: {restored}");
    assert_eq!(
        restored["session"]["id"].as_str(),
        Some(project_id.as_str())
    );
    assert_eq!(restored["session"]["name"], "Project E2E");
    let (_, listed) = api.get("/sessions").await;
    assert!(sessions_contain(&listed, &project_id));

    let (status, call_ticket_body) = api.post("/ticket", json!({ "scope": "call-live" })).await;
    assert_eq!(status, 200);
    exercise_call_live(
        &base,
        call_ticket_body["ticket"].as_str().expect("call ticket"),
    )
    .await;

    server.stop();
    for relative in [
        "data/kou.db",
        "data/push/queue.sqlite",
        "data/cron/jobs.json",
    ] {
        let path = cwd.join(relative);
        assert!(path.is_file(), "missing persisted file {}", path.display());
    }

    let second_port = free_port();
    write_workspace(cwd, second_port, &fake.base_url);
    let mut restarted = ServerProcess::spawn(cwd, second_port, &envs).expect("spawn restarted");
    let restarted_base = restarted.base_url.clone();
    let health = restarted
        .wait_healthy(&client, Duration::from_secs(20))
        .await
        .unwrap_or_else(|e| panic!("restarted server did not become healthy: {e}"));
    assert_eq!(
        health["instanceId"].as_str(),
        Some(instance_id.as_str()),
        "instance changed"
    );
    assert_eq!(health["version"], env!("CARGO_PKG_VERSION"));
    let restarted_api = Api {
        client: &client,
        base: restarted_base,
        token: api.token.clone(),
    };
    let (status, devices) = restarted_api.get("/devices").await;
    assert_eq!(
        status, 200,
        "device token did not survive restart: {devices}"
    );
    assert!(
        devices["devices"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["id"].as_str() == Some(device_id.as_str()) && d["hasKey"] == true)
    );
    let (status, sessions) = restarted_api.get("/sessions").await;
    assert_eq!(status, 200);
    assert!(
        sessions["sessions"].as_array().unwrap().iter().any(|s| {
            s["id"].as_str() == Some(project_id.as_str()) && s["name"] == "Project E2E"
        }),
        "session did not survive restart: {sessions}"
    );
    let (status, history) = restarted_api.get("/history?limit=10").await;
    assert_eq!(status, 200);
    assert!(
        history_has(&history, "user", "hola"),
        "history lost user after restart: {history}"
    );
    assert!(
        history_has(&history, "assistant", FAKE_REPLY),
        "history lost reply: {history}"
    );
    let (status, feed) = restarted_api
        .get(&format!("/pending?since=0&epoch={epoch}"))
        .await;
    assert_eq!(status, 200);
    assert_eq!(
        feed["epoch"].as_str(),
        Some(epoch.as_str()),
        "epoch changed: {feed}"
    );
    assert!(
        feed.get("reset").is_none(),
        "event feed reset after restart: {feed}"
    );
    assert!(feed["events"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|e| e["kind"] == "user" && e["text"] == "hola")
    }));
    restarted.stop();
    let log_path = cwd.join("data/logs/agent.log");
    assert!(
        log_path.is_file(),
        "missing persisted file {}: logs dir exists={} but the server writes no log line",
        log_path.display(),
        cwd.join("data/logs").is_dir()
    );
}
