// Final gateway parity flows: connectors, voice/dictation/memory, compose and upload turns,
// browser handoff publishing and view media serving.
#[path = "gateway_final_helpers.rs"]
mod helpers;
#[path = "gateway_support.rs"]
mod support;

use std::path::Path;
use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use kou::gateway::connectors::{clear_connector_override, set_connector_override};
use kou::tools::browser::HandoffOutcome;
use kou_protocol::{HandoffStatus, PushEvent};
use serde_json::{Value, json};

use helpers::*;

#[tokio::test]
async fn connectors_declare_detect_and_import_with_a_fake_probe() {
    let home = tempfile::tempdir().unwrap();
    let auth = home.path().join(".local/share/opencode/auth.json");
    std::fs::create_dir_all(auth.parent().unwrap()).unwrap();
    std::fs::write(
        &auth,
        json!({ "opencode": { "type": "oauth", "access": "synthetic-access", "refresh": "synthetic-refresh", "expires": 4102444800000u64 } }).to_string(),
    )
    .unwrap();
    let transport = Arc::new(FakeTransport {
        calls: Mutex::new(Vec::new()),
    });
    set_connector_override(
        home.path().to_string_lossy().into_owned(),
        transport.clone(),
    );
    let rig = support::new_rig(None, None);
    let (status, _) = json_call(rig.state.clone(), "GET", "/connectors", None, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, declared) = json_call(
        rig.state.clone(),
        "GET",
        "/connectors",
        Some(&rig.token),
        "",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let entries = declared["connectors"].as_array().unwrap();
    assert!(
        entries
            .iter()
            .any(|entry| entry["id"] == "opencode" && entry["reads"].is_array())
    );
    let (_, detected) = json_call(
        rig.state.clone(),
        "GET",
        "/connectors?detect=1",
        Some(&rig.token),
        "",
    )
    .await;
    assert!(
        detected["connectors"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["id"] == "opencode" && entry["found"] == true)
    );
    let (status, imported) = json_call(
        rig.state.clone(),
        "POST",
        "/connectors/import",
        Some(&rig.token),
        r#"{"connector":"opencode","source":"opencode:opencode"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{imported}");
    assert_eq!(imported["apiKey"], "");
    assert_eq!(imported["test"]["ok"], true);
    assert!(!imported.to_string().contains("synthetic-access"));
    assert!(
        transport
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|url| url.contains("/models"))
    );
    for (body, expected) in [
        ("{}", "invalid_request"),
        (
            r#"{"connector":"","source":""}"#,
            "missing connector or source",
        ),
        (
            r#"{"connector":"opencode","source":"missing"}"#,
            "import_failed",
        ),
    ] {
        let (status, error) = json_call(
            rig.state.clone(),
            "POST",
            "/connectors/import",
            Some(&rig.token),
            body,
        )
        .await;
        assert_eq!(
            (status, error["error"].as_str()),
            (StatusCode::BAD_REQUEST, Some(expected))
        );
    }
    clear_connector_override();
}

#[tokio::test]
async fn voice_dictation_and_memory_prepare_routes_use_live_models() {
    let rig = support::new_rig(None, None);
    let (status, voice) = json_call(
        rig.state.clone(),
        "POST",
        "/voice/prepare",
        Some(&rig.token),
        "{}",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(voice["ok"], true);
    assert!(voice["models"]["stt"]["model"].is_string());
    assert!(voice["models"]["tts"]["state"].is_string());
    let (status, bad) = json_call(
        rig.state.clone(),
        "POST",
        "/voice/prepare",
        Some(&rig.token),
        r#"{"extra":1}"#,
    )
    .await;
    assert_eq!(
        (status, bad["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("invalid_request"))
    );
    for (uri, body, expected) in [
        ("/voice/test", r#"{"text":"  "}"#, "text is required"),
        (
            "/voice/test/transcribe",
            r#"{"audioBase64":""}"#,
            "audioBase64 is required",
        ),
        (
            "/voice/test/transcribe",
            r#"{"audioBase64":"===="}"#,
            "audioBase64 is empty",
        ),
    ] {
        let (status, error) =
            json_call(rig.state.clone(), "POST", uri, Some(&rig.token), body).await;
        assert_eq!(
            (status, error["error"].as_str()),
            (StatusCode::BAD_REQUEST, Some(expected))
        );
    }
    let (status, memory) = json_call(
        rig.state.clone(),
        "POST",
        "/memory/prepare",
        Some(&rig.token),
        "{}",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(memory["ok"], true);
    assert!(memory["models"]["embedder"]["model"].is_string());
    assert!(memory["models"]["reranker"]["state"].is_string());
    for uri in ["/dictation/prepare", "/dictation/release"] {
        let (status, result) =
            json_call(rig.state.clone(), "POST", uri, Some(&rig.token), "").await;
        assert_eq!(
            (status, result["ok"].as_bool()),
            (StatusCode::OK, Some(true))
        );
    }
    let (status, foreground) = json_call(
        rig.state.clone(),
        "POST",
        "/dictation/foreground",
        Some(&rig.token),
        "",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(foreground["ok"], true);
    assert!(foreground["window"].is_null() || foreground["window"].is_u64());
    for (uri, body, expected) in [
        (
            "/dictation/transcribe",
            r#"{"audioBase64":""}"#,
            "audioBase64 is required",
        ),
        (
            "/dictation/transcribe",
            r#"{"audioBase64":"===="}"#,
            "audioBase64 is empty",
        ),
        ("/dictation/type", r#"{"text":"   "}"#, "text is required"),
        ("/dictation/focus", r#"{"window":0}"#, "invalid_request"),
        ("/dictation/focus", r#"{}"#, "invalid_request"),
        (
            "/dictation/type",
            r#"{"text":"hi","window":-1}"#,
            "invalid_request",
        ),
    ] {
        let (status, error) =
            json_call(rig.state.clone(), "POST", uri, Some(&rig.token), body).await;
        assert_eq!(
            (status, error["error"].as_str()),
            (StatusCode::BAD_REQUEST, Some(expected))
        );
    }
}

#[tokio::test]
async fn compose_and_upload_with_caption_start_a_turn_with_media_and_todo() {
    let runner = CaptureRunner::new();
    let rig = support::new_rig(None, Some(runner.clone()));
    let image = [137u8, 80, 78, 71, 1, 2, 3];
    let body = multipart(
        "xyz",
        &[
            ("text", "look at this"),
            ("todo", r#"{"id":"t-1","title":"Review"}"#),
        ],
        &[("image", "shot.png", "image/png", &image)],
    );
    let (status, _, bytes) = raw(
        rig.state.clone(),
        "POST",
        "/compose",
        Some(&rig.token),
        Some(("content-type", "multipart/form-data; boundary=xyz")),
        body,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::ACCEPTED,
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    let composed: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(composed["ok"], true);
    assert_eq!(composed["attachments"][0]["mime"], "image/png");
    assert_eq!(composed["attachments"][0]["name"], "shot.png");
    let path = composed["path"].as_str().unwrap();
    assert!(
        Path::new(path).is_file()
            && composed["media"]
                .as_str()
                .unwrap()
                .starts_with("/media?path=")
    );
    support::until(|| runner.texts().len() == 1).await;
    let turn = runner.turns.lock().unwrap()[0].clone();
    assert_eq!(turn.text, format!("[file {path} (image/png)] look at this"));
    assert_eq!(turn.todo.as_ref().map(|todo| todo.id.as_str()), Some("t-1"));
    for (content_type, body, expected) in [
        (
            "application/json",
            Vec::new(),
            "Expected multipart/form-data",
        ),
        (
            "multipart/form-data; boundary=xyz",
            multipart("xyz", &[("unknown", "x")], &[]),
            "invalid_request",
        ),
        (
            "multipart/form-data; boundary=xyz",
            multipart("xyz", &[("text", "no image")], &[]),
            "image required",
        ),
    ] {
        let (got, _, bytes) = raw(
            rig.state.clone(),
            "POST",
            "/compose",
            Some(&rig.token),
            Some(("content-type", content_type)),
            body,
        )
        .await;
        assert_eq!(got, StatusCode::BAD_REQUEST);
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["error"], expected);
    }
    let no_agent = support::new_rig(None, None);
    let body = multipart("xyz", &[], &[("image", "a.png", "image/png", &image)]);
    let (status, _, _) = raw(
        no_agent.state.clone(),
        "POST",
        "/compose",
        Some(&no_agent.token),
        Some(("content-type", "multipart/form-data; boundary=xyz")),
        body,
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

    let uploaded = support::new_rig(None, Some(runner.clone()));
    let (status, _, bytes) = raw(
        uploaded.state.clone(),
        "POST",
        "/upload?name=note.txt&caption=hello%20there",
        Some(&uploaded.token),
        Some(("content-type", "text/plain")),
        b"document".to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let upload: Value = serde_json::from_slice(&bytes).unwrap();
    support::until(|| runner.texts().len() == 2).await;
    assert_eq!(
        runner.texts()[1],
        format!(
            "[file {} (text/plain)] hello there",
            upload["path"].as_str().unwrap()
        )
    );

    let voiced = support::new_rig(None, Some(runner.clone()));
    voiced
        .state
        .push_runtime()
        .set_transcriber(Arc::new(|_, _| Some("heard".to_owned())));
    let body = multipart(
        "xyz",
        &[("text", "caption")],
        &[
            ("image", "shot.png", "image/png", &image),
            ("audio", "voice.wav", "audio/wav", &[82u8, 73, 70, 70]),
        ],
    );
    let (status, _, bytes) = raw(
        voiced.state.clone(),
        "POST",
        "/compose",
        Some(&voiced.token),
        Some(("content-type", "multipart/form-data; boundary=xyz")),
        body,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::ACCEPTED,
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    let composed: Value = serde_json::from_slice(&bytes).unwrap();
    let image_path = composed["path"].as_str().unwrap();
    support::until(|| runner.texts().len() == 3).await;
    let text = &runner.texts()[2];
    assert!(
        text.starts_with(&format!("[file {image_path} (image/png)] [audio ")),
        "{text}"
    );
    assert!(text.contains("(transcribed)]: heard caption"), "{text}");
}

#[tokio::test]
async fn browser_hub_publishes_handoff_and_view_media_uses_view_validation() {
    let rig = support::new_rig(None, None);
    let _ = json_call(rig.state.clone(), "GET", "/health", None, "").await;
    let hub = rig.state.push_runtime().browser_hub(&rig.state);
    let requester = hub.clone();
    let pending = tokio::spawn(async move {
        requester
            .request("Link account", "kou", None, Some("kou"))
            .await
    });
    support::until(|| {
        rig.events
            .since(0, 50)
            .unwrap()
            .iter()
            .any(|event| matches!(event, PushEvent::Handoff(_)))
    })
    .await;
    hub.cancel_active().await;
    assert_eq!(pending.await.unwrap().unwrap(), HandoffOutcome::Cancelled);
    let events = rig.events.since(0, 50).unwrap();
    let handoff = events
        .iter()
        .find_map(|event| match event {
            PushEvent::Handoff(handoff) => Some(handoff),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        (handoff.message.as_str(), handoff.session_id.as_deref()),
        ("Link account", Some("kou"))
    );
    let done = events
        .iter()
        .find_map(|event| match event {
            PushEvent::HandoffDone(done) => Some(done),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        (done.status, done.session_id.as_deref()),
        (HandoffStatus::Cancelled, Some("kou"))
    );

    let image_path = rig.dir.path().join("pic.png");
    std::fs::write(&image_path, [1u8, 2, 3]).unwrap();
    let uri = format!(
        "/view/media?path={}",
        percent(&image_path.to_string_lossy())
    );
    let (status, _, _) = raw(rig.state.clone(), "GET", &uri, None, None, Vec::new()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, headers, bytes) = raw(
        rig.state.clone(),
        "GET",
        &uri,
        Some(&rig.token),
        None,
        Vec::new(),
    )
    .await;
    assert_eq!(
        (status, bytes.as_slice()),
        (StatusCode::OK, &[1u8, 2, 3][..])
    );
    assert_eq!(headers["content-type"], "image/png");
    assert_eq!(headers["x-content-type-options"], "nosniff");
    assert!(
        headers["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("sandbox")
    );
    let text_path = rig.dir.path().join("note.txt");
    std::fs::write(&text_path, b"x").unwrap();
    for (raw_path, status, expected) in [
        (
            "relative.png".to_owned(),
            StatusCode::FORBIDDEN,
            "path must be absolute",
        ),
        (
            text_path.to_string_lossy().into_owned(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "only image files are allowed",
        ),
        (
            rig.dir
                .path()
                .join("missing.png")
                .to_string_lossy()
                .into_owned(),
            StatusCode::NOT_FOUND,
            "file not found",
        ),
    ] {
        let uri = format!("/view/media?path={}", percent(&raw_path));
        let (got, _, bytes) = raw(
            rig.state.clone(),
            "GET",
            &uri,
            Some(&rig.token),
            None,
            Vec::new(),
        )
        .await;
        assert_eq!(got, status);
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["error"], expected);
    }
}

#[tokio::test]
async fn uploaded_files_expose_restored_attachments_in_pending_and_history() {
    let rig = support::new_rig(None, None);
    let png = [0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
    let (status, _, bytes) = raw(
        rig.state.clone(),
        "POST",
        "/upload?name=p.png",
        Some(&rig.token),
        Some(("content-type", "image/png")),
        png.to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let uploaded: Value = serde_json::from_slice(&bytes).unwrap();
    let path = uploaded["path"].as_str().unwrap();
    assert!(!path.contains("/./") && !path.contains("\\.\\"));
    let name = Path::new(path)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap()
        .to_owned();
    assert!(name.ends_with("-p.png"));
    let (epoch, _) = rig.events.metadata().unwrap();
    let uri = format!("/pending?since=0&epoch={epoch}");
    let (status, _, bytes) = raw(
        rig.state.clone(),
        "GET",
        &uri,
        Some(&rig.token),
        None,
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let pending: Value = serde_json::from_slice(&bytes).unwrap();
    let user = pending["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|event| event["kind"] == "user")
        .unwrap();
    assert_eq!(user["text"], json!(""));
    assert_eq!(user["attachments"][0]["path"], json!(path));
    assert_eq!(user["attachments"][0]["mime"], json!("image/png"));
    assert_eq!(user["attachments"][0]["name"], json!(name));
    assert_eq!(user["attachment"]["name"], json!(name));
    assert!(user["attachment"].get("bytes").is_none());
    assert!(user["attachments"][0].get("bytes").is_none());

    let (status, history) = json_call(
        rig.state.clone(),
        "GET",
        "/history?sessionId=kou",
        Some(&rig.token),
        "",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let row = history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["role"] == "user")
        .unwrap();
    assert_eq!(row["text"], json!(""));
    assert_eq!(row["attachment"]["name"], json!(name));
    assert_eq!(row["attachments"][0]["path"], json!(path));
    assert!(row["attachment"].get("bytes").is_none());
}
