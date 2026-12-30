// Push gateway settings, audio upload and notification device flows over HTTP and the store.
#[path = "gateway_support.rs"]
mod support;

use std::sync::Arc;

use axum::http::StatusCode;
use base64::Engine;
use kou::gateway::devices::StoreTokens;
use kou::gateway::push::notify::{NotifyService, PlainTestSealer};
use serde_json::{Value, json};
use support::*;

#[tokio::test]
async fn settings_and_permissions_round_trip_and_persist() {
    let rig = new_rig(None, None);
    std::fs::write(
        rig.dir.path().join("kou.config.json"),
        serde_json::to_string_pretty(&json!({
            "$comment": "keep me",
            "model": "openai/gpt-4o-mini",
            "permissions": {
                "$comment": "permissions note",
                "tools": { "read": "ask" },
                "exec": { "ask": ["git push*"] }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let (status, _) = call(rig.state.clone(), "GET", "/settings", None, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, settings) =
        call(rig.state.clone(), "GET", "/settings", Some(&rig.token), "").await;
    assert_eq!(status, StatusCode::OK);
    assert!(settings.get("model").is_none() && settings.get("provider").is_none());
    assert!(
        settings["voice"]["engines"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e == "phonon")
    );
    assert_eq!(settings["telemetry"]["enabled"], true);

    for patch in [
        json!({ "model": "openai/gpt-4o-mini" }),
        json!({ "voice": { "engine": { "name": "custom", "command": "speak", "format": "wav", "args": ["{output}"], "ignored": true } } }),
    ] {
        let (status, _) = call(
            rig.state.clone(),
            "POST",
            "/settings",
            Some(&rig.token),
            &patch.to_string(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{patch}");
    }
    let patch = json!({
        "compactionThreshold": 0.7,
        "telemetry": { "enabled": false },
        "voice": {
            "provider": "custom",
            "engine": { "name": "custom", "command": "speak", "format": "wav", "args": ["{output}"] }
        }
    });
    let (status, tuned) = call(
        rig.state.clone(),
        "POST",
        "/settings",
        Some(&rig.token),
        &patch.to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{tuned}");
    assert_eq!(tuned["compactionThreshold"], 0.7);
    assert_eq!(tuned["telemetry"]["enabled"], false);
    assert_eq!(tuned["voice"]["provider"], "custom");
    assert!(
        tuned["voice"]["engines"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e == "custom")
    );
    let read_file = |name: &str| -> Value {
        serde_json::from_str(&std::fs::read_to_string(rig.dir.path().join(name)).unwrap()).unwrap()
    };
    assert_eq!(read_file("tuning.json")["compactionThreshold"], 0.7);
    assert_eq!(read_file("telemetry.json")["enabled"], false);
    assert_eq!(
        read_file("voice.json")["providers"]["custom"]["command"],
        "speak"
    );

    let (status, _) = call(rig.state.clone(), "GET", "/permissions", None, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, before) = call(
        rig.state.clone(),
        "GET",
        "/permissions",
        Some(&rig.token),
        "",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let tool_names: Vec<&str> = before["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        tool_names,
        vec![
            "bash",
            "browser",
            "call",
            "clarify",
            "codemode",
            "computer",
            "delegate_task",
            "edit",
            "manual",
            "memory",
            "process_manage",
            "read",
            "record",
            "routine",
            "search_files",
            "search_history",
            "send_message",
            "sessions",
            "skill",
            "speak",
            "todo",
            "transcribe",
            "vault",
            "widget",
            "write",
        ]
    );
    let read = before["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "read")
        .unwrap();
    assert_eq!(read["default"], "ask");
    assert_eq!(before["exec"], json!({ "ask": ["git push*"], "deny": [] }));

    let patch = json!({
        "tools": { "memory": { "write": "deny", "search": "ask" }, "read": null },
        "exec": { "deny": ["rm *"] }
    });
    let (status, changed) = call(
        rig.state.clone(),
        "POST",
        "/permissions",
        Some(&rig.token),
        &patch.to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    let memory = changed["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "memory")
        .unwrap();
    assert_eq!(memory["default"], "auto");
    assert_eq!(memory["rules"], json!({ "write": "deny", "search": "ask" }));
    let read = changed["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "read")
        .unwrap();
    assert_eq!(read["default"], "auto");
    assert_eq!(
        changed["exec"],
        json!({ "ask": ["git push*"], "deny": ["rm *"] })
    );
    let persisted = read_file("kou.config.json");
    assert_eq!(persisted["$comment"], "keep me");
    assert_eq!(
        (
            persisted["modelProfiles"]["default"]["primary"]["provider"].as_str(),
            persisted["modelProfiles"]["default"]["primary"]["model"].as_str()
        ),
        (Some("openai"), Some("gpt-4o-mini"))
    );
    assert_eq!(persisted["permissions"]["$comment"], "permissions note");
    assert_eq!(
        persisted["permissions"]["tools"],
        json!({ "memory": { "search": "ask", "write": "deny" } })
    );
    assert_eq!(
        persisted["permissions"]["exec"],
        json!({ "ask": ["git push*"], "deny": ["rm *"] })
    );
    for bad in [
        json!({ "tools": { "memory": "allow" } }),
        json!({ "exec": { "ask": "nope" } }),
    ] {
        let (status, _) = call(
            rig.state.clone(),
            "POST",
            "/permissions",
            Some(&rig.token),
            &bad.to_string(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    assert_eq!(
        read_file("kou.config.json")["permissions"]["tools"],
        persisted["permissions"]["tools"]
    );
}

#[tokio::test]
async fn voice_upload_persists_layout_transcribes_and_honours_the_audio_limit() {
    let runner = RecordingRunner::new();
    let rig = new_rig(None, Some(runner.clone()));
    rig.state
        .push_runtime()
        .set_transcriber(Arc::new(|bytes, name| {
            name.ends_with(".wav")
                .then(|| format!("heard {}", bytes.len()))
        }));
    let (status, bytes) = raw_call(
        rig.state.clone(),
        "POST",
        "/upload?name=voice.wav&caption=",
        Some(&rig.token),
        Some("audio/wav"),
        vec![82, 73, 70, 70],
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let uploaded: Value = serde_json::from_slice(&bytes).unwrap();
    let path = uploaded["path"].as_str().unwrap();
    assert!(path.contains("inbox") && path.ends_with("-voice.wav"));
    let media = uploaded["media"].as_str().unwrap();
    assert!(media.starts_with("/media?path=") && media.contains("voice.wav"));
    until(|| runner.texts().len() == 1).await;
    assert_eq!(
        runner.texts()[0],
        format!("[audio {path} (transcribed)]: heard 4")
    );
    until(|| {
        !rig.dir
            .path()
            .join("push/voice-uploads")
            .read_dir()
            .map(|mut entries| entries.next().is_some())
            .unwrap_or(false)
    })
    .await;
    let (status, history) = call(rig.state.clone(), "GET", "/history", Some(&rig.token), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(history["messages"][0]["text"], "heard 4");
    assert_eq!(history["messages"][0]["attachment"]["mime"], "audio/wav");

    let pending = new_rig(None, None);
    let upload_id = "a".repeat(32);
    for _ in 0..2 {
        let (status, bytes) = raw_call(
            pending.state.clone(),
            "POST",
            &format!("/upload?name=voice.wav&caption=note&uploadId={upload_id}"),
            Some(&pending.token),
            Some("audio/wav"),
            vec![82, 73, 70, 70],
        )
        .await;
        assert_eq!(status, StatusCode::ACCEPTED);
        let uploaded: Value = serde_json::from_slice(&bytes).unwrap();
        let path = uploaded["path"].as_str().unwrap();
        assert!(path.ends_with(&format!("{upload_id}-voice.wav")));
        assert!(std::path::Path::new(path).is_file());
    }
    let metadata: Value = serde_json::from_str(
        &std::fs::read_to_string(
            pending
                .dir
                .path()
                .join("push/voice-uploads")
                .join(format!("{upload_id}.json")),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        (
            metadata["name"].as_str(),
            metadata["caption"].as_str(),
            metadata["sessionId"].as_str()
        ),
        (Some("voice.wav"), Some("note"), Some("kou"))
    );

    let big = vec![0u8; kou::gateway::http::MAX_UPLOAD + 1];
    let no_dir = without_data_dir(&pending);
    let (status, bytes) = raw_call(
        no_dir.clone(),
        "POST",
        "/upload?name=big.bin",
        Some(&pending.token),
        Some("application/octet-stream"),
        big.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(String::from_utf8_lossy(&bytes).contains("the file exceeds 50 MB"));
    let (status, bytes) = raw_call(
        no_dir,
        "POST",
        "/upload?name=long.wav",
        Some(&pending.token),
        Some("audio/wav"),
        big,
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["error"],
        "channel has no agent"
    );
    let (status, _) = raw_call(
        pending.state.clone(),
        "POST",
        "/upload?name=voice.wav&uploadId=not-hex",
        Some(&pending.token),
        Some("audio/wav"),
        vec![1, 2, 3],
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn notify_routes_validate_and_persist_devices_and_envelopes() {
    let rig = new_rig(None, None);
    let relay = FakeRelay::new();
    let service = Arc::new(NotifyService::with_transport(
        rig.dir.path(),
        Arc::new(StoreTokens(rig.devices.clone())),
        "http://relay.test",
        relay.clone(),
        Arc::new(PlainTestSealer),
    ));
    rig.state.push_runtime().set_notify(service.clone());

    let (status, _) = call(rig.state.clone(), "GET", "/notify", None, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, info) = call(rig.state.clone(), "GET", "/notify", Some(&rig.token), "").await;
    assert_eq!(status, StatusCode::OK);
    assert!(!info["publicKey"].as_str().unwrap().is_empty());
    assert_eq!(info["relay"], "http://relay.test");

    let (status, rejected) = call(
        rig.state.clone(),
        "POST",
        "/notify",
        Some(&rig.token),
        &json!({ "token": "fcm-1", "key": "not-a-key" }).to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(rejected["ok"], false);

    let key =
        "BPfToK1FpXjXzmEhRCWbYUaJ2BEyCzqBBJx2f-JFpV32kTzJn7wZapJwcjQ5pWYk_Wi3C0SjJLM3pCaKSm630W4"
            .to_owned();
    let (status, registered) = call(
        rig.state.clone(),
        "POST",
        "/notify",
        Some(&rig.token),
        &json!({ "token": "fcm-1", "key": key }).to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{registered}");
    assert_eq!(registered["ok"], true);
    assert_eq!(registered["instanceId"], "relay-instance");
    assert!(relay.calls().iter().any(|call| matches!(
        call,
        RelayCall::PutDevice { token, .. } if token == "fcm-1"
    )));
    let persisted: Value = serde_json::from_str(
        &std::fs::read_to_string(rig.dir.path().join("push/notify.json")).unwrap(),
    )
    .unwrap();
    let device = persisted["devices"][0].clone();
    assert_eq!(device["deviceId"], rig.device_id);
    assert_eq!(device["fcmToken"], "fcm-1");
    assert_eq!(device["publicKey"], key);
    assert!(device["relayDeviceId"].as_str().is_some());

    let mut extra = serde_json::Map::new();
    extra.insert("sessionId".to_owned(), json!("kou"));
    service
        .notify(
            "Hola,\n esto es una prueba",
            7,
            "message",
            &extra,
            Some("Work"),
        )
        .await;
    let wake = relay
        .calls()
        .into_iter()
        .find_map(|call| match call {
            RelayCall::Wake {
                relay_device_id,
                reference,
                boxed,
            } => Some((relay_device_id, reference, boxed)),
            _ => None,
        })
        .expect("wake sent");
    assert_eq!(wake.0, device["relayDeviceId"].as_str().unwrap());
    let plain = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(wake.2)
        .unwrap();
    let payload: Value = serde_json::from_slice(&plain).unwrap();
    assert_eq!(payload["title"], "kou");
    assert_eq!(payload["body"], "Hola, esto es una prueba");
    assert_eq!(payload["kind"], "message");
    assert_eq!(payload["eventId"], 7);
    assert_eq!(payload["sessionId"], "kou");
    assert_eq!(payload["sessionName"], "Work");
    assert_eq!(wake.1.len(), 36);

    rig.devices
        .revoke(&rig.device_id, kou::gateway::devices::now_ms())
        .unwrap();
    let before = relay.calls().len();
    service.notify("gone", 8, "message", &extra, None).await;
    let after = relay.calls();
    assert!(
        after[before..]
            .iter()
            .any(|call| matches!(call, RelayCall::DeleteDevice { .. }))
    );
    assert!(
        !after[before..]
            .iter()
            .any(|call| matches!(call, RelayCall::Wake { .. }))
    );
    assert!(service.devices_snapshot().is_empty());
}
