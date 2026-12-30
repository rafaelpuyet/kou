// Gateway parity fixes: pairing keys, read notifications, pending visibility, history
// subagents, upload delivery ids, model catalog/custom models, media markers and computer status.
#[path = "gateway_parity_support.rs"]
mod parity;
#[path = "gateway_support.rs"]
mod support;

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use futures_util::future::BoxFuture;
use kou::connectors::{CredentialSource, ProbeRequestOptions, ProbeTransport};
use kou::gateway::call::{InviteEvent, InviteRequest};
use kou::gateway::devices::{DeviceStore, StoreTokens, now_ms};
use kou::gateway::push::notify::{NotifyService, PlainTestSealer};
use kou::gateway::server::{forget_computer_status_provider, install_computer_status_provider};
use kou::gateway::{GatewayState, PushPairing};
use kou::integrations::http::{HttpRequest, HttpResponse};
use kou::subagents::{
    SessionSpec, SubagentRun, clear_subagent_run, create_session, save_subagent_run,
};
use kou::tools::computer::ComputerStatus;
use kou_protocol::{
    PairRequest, PushEvent, QuestionDoneEvent, QuestionEvent, SettingsResponse, SubagentsSummary,
};
use serde_json::{Value, json};

fn pairing_state(dir: &Path) -> (Arc<GatewayState>, Arc<DeviceStore>) {
    let store = Arc::new(DeviceStore::in_memory().unwrap());
    let mut state = parity::base_state(Some(dir));
    state.devices = Arc::new(StoreTokens(store.clone()));
    state.pairing = Some(Arc::new(PushPairing::new(
        store.clone(),
        "instance-1",
        "server-key",
    )));
    (Arc::new(state), store)
}

#[tokio::test]
async fn pair_accepts_public_key_and_defaults_the_phone_name() {
    let dir = tempfile::tempdir().unwrap();
    let (state, store) = pairing_state(dir.path());
    let signing = SigningKey::from_bytes(&[7u8; 32]);
    let public = support::base64_standard(signing.verifying_key().as_bytes());
    let body =
        json!({ "code": store.new_pair_code(now_ms()).unwrap(), "publicKey": public }).to_string();
    let (status, paired) = parity::call(state.clone(), "POST", "/pair", None, &body).await;
    assert_eq!(status, StatusCode::OK, "{paired}");
    assert_eq!(
        (
            paired["device"]["name"].as_str(),
            paired["device"]["hasKey"].as_bool()
        ),
        (Some("phone"), Some(true))
    );
    let token = paired["token"].as_str().unwrap();
    let signature = support::base64_standard(&signing.sign(b"challenge").to_bytes());
    assert!(
        store
            .verify_signature(token, "challenge", Some(&signature))
            .unwrap()
    );
    assert!(
        !store
            .verify_signature(token, "other", Some(&signature))
            .unwrap()
    );

    let legacy = SigningKey::from_bytes(&[8u8; 32]);
    let body = json!({
        "code": store.new_pair_code(now_ms()).unwrap(),
        "public_key": support::base64_standard(legacy.verifying_key().as_bytes()),
        "name": "Legacy"
    })
    .to_string();
    let (status, paired) = parity::call(state, "POST", "/pair", None, &body).await;
    assert_eq!(status, StatusCode::OK, "{paired}");
    assert_eq!(
        (
            paired["device"]["name"].as_str(),
            paired["device"]["hasKey"].as_bool()
        ),
        (Some("Legacy"), Some(true))
    );
}

#[tokio::test]
async fn marking_read_and_writing_notify_phones_with_a_read_push() {
    let rig = support::new_rig(None, None);
    let relay = support::FakeRelay::new();
    let service = Arc::new(NotifyService::with_transport(
        rig.dir.path(),
        Arc::new(StoreTokens(rig.devices.clone())),
        "http://relay.test",
        relay.clone(),
        Arc::new(PlainTestSealer),
    ));
    rig.state.push_runtime().set_notify(service.clone());
    let key =
        "BPfToK1FpXjXzmEhRCWbYUaJ2BEyCzqBBJx2f-JFpV32kTzJn7wZapJwcjQ5pWYk_Wi3C0SjJLM3pCaKSm630W4"
            .to_owned();
    assert!(service.register(&rig.token, "fcm-1", &key).await);

    let old: PushEvent = serde_json::from_value(json!({
        "id": 0, "kind": "message", "at": now_ms() - 2000, "sessionId": "kou", "text": "old"
    }))
    .unwrap();
    let old_id = rig.events.append_new(old).unwrap();
    let body = json!({ "id": "kou", "through": old_id }).to_string();
    let (status, read) = support::call(
        rig.state.clone(),
        "POST",
        "/sessions/read",
        Some(&rig.token),
        &body,
    )
    .await;
    assert_eq!((status, read), (StatusCode::OK, json!({ "unread": 0 })));
    let wakes = || -> Vec<Value> {
        relay
            .calls()
            .into_iter()
            .filter_map(|call| match call {
                support::RelayCall::Wake { boxed, .. } => Some(boxed),
                _ => None,
            })
            .map(|boxed| {
                let plain = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(boxed)
                    .unwrap();
                serde_json::from_slice(&plain).unwrap()
            })
            .collect()
    };
    support::until(|| !wakes().is_empty()).await;
    let first = wakes();
    assert_eq!(first.len(), 1);
    assert_eq!(
        (
            first[0]["kind"].as_str(),
            first[0]["body"].as_str(),
            first[0]["sessionId"].as_str()
        ),
        (Some("read"), Some("Read"), Some("kou"))
    );
    assert_eq!(
        (first[0]["through"].as_i64(), first[0]["eventId"].as_i64()),
        (Some(old_id), Some(rig.events.cursor().unwrap()))
    );

    let old_again: PushEvent = serde_json::from_value(json!({
        "id": 0, "kind": "message", "at": now_ms() - 2000, "sessionId": "kou", "text": "again"
    }))
    .unwrap();
    rig.events.append_new(old_again).unwrap();
    let (status, bytes) = support::raw_call(
        rig.state.clone(),
        "POST",
        "/upload?name=note.txt",
        Some(&rig.token),
        Some("text/plain"),
        b"written".to_vec(),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::ACCEPTED,
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    support::until(|| wakes().len() >= 2).await;
}

#[tokio::test]
async fn pending_hides_stale_calls_closed_prompts_and_clarifications() {
    let rig = support::new_rig(None, None);
    let captured: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let target = captured.clone();
    rig.state.calls.invites().configure(
        Arc::new(move |event| {
            if let InviteEvent::Request { call_id, .. } = event {
                *target.lock().unwrap() = Some(call_id);
            }
        }),
        None,
        Some(Duration::from_secs(30)),
    );
    let invites = rig.state.calls.invites().clone();
    let ringing = tokio::spawn(async move {
        invites
            .request(InviteRequest::new("urgent", "routine"))
            .await
    });
    support::until(|| captured.lock().unwrap().is_some()).await;
    let ringing_id = captured.lock().unwrap().clone().unwrap();
    let now = now_ms();
    for value in [
        json!({ "id": 0, "kind": "call-request", "at": now, "callId": "gone", "reason": "old", "expiresAt": now + 60_000, "initiator": "routine" }),
        json!({ "id": 0, "kind": "call-request", "at": now, "callId": ringing_id, "reason": "urgent", "expiresAt": now + 60_000, "initiator": "routine" }),
        json!({ "id": 0, "kind": "approval", "at": now, "requestId": "closed", "text": "done?", "expiresAt": now + 60_000, "options": [] }),
        json!({ "id": 0, "kind": "approval-done", "at": now, "requestId": "closed", "side": "no" }),
    ] {
        let event: PushEvent = serde_json::from_value(value).unwrap();
        rig.events.append_new(event).unwrap();
    }
    let clarification: PushEvent = serde_json::from_value(json!({
        "id": 0, "kind": "user", "at": now, "sessionId": "kou", "text": "answer"
    }))
    .unwrap();
    rig.events
        .append_user_clarification(clarification, 1)
        .unwrap();

    let (status, page) = support::call(
        rig.state.clone(),
        "GET",
        "/pending?since=0&epoch=test-epoch",
        Some(&rig.token),
        "",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let events = page["events"].as_array().unwrap();
    let kinds: Vec<&str> = events
        .iter()
        .map(|event| event["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, vec!["call-request", "approval-done"]);
    assert_eq!(events[0]["callId"], ringing_id);
    rig.state.calls.invites().stop();
    let _ = ringing.await;
}

#[tokio::test]
async fn history_reports_active_subagents_for_the_session() {
    let rig = support::new_rig(None, None);
    let dir = rig.dir.path();
    let (status, empty) =
        support::call(rig.state.clone(), "GET", "/history", Some(&rig.token), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty["subagents"], json!({ "active": 0, "items": [] }));

    let session =
        create_session(dir, &SessionSpec::new("agent-1", "Reader").with_owner("")).unwrap();
    save_subagent_run(
        dir,
        &SubagentRun::normal(&session, "", "kou", false, "read docs", ""),
    )
    .unwrap();
    let other = create_session(dir, &SessionSpec::new("agent-2", "Other").with_owner("")).unwrap();
    save_subagent_run(
        dir,
        &SubagentRun::normal(&other, "", "work", false, "other", ""),
    )
    .unwrap();
    let (status, page) =
        support::call(rig.state.clone(), "GET", "/history", Some(&rig.token), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["subagents"]["active"], 1);
    assert_eq!(
        page["subagents"]["items"],
        json!([{ "id": "agent-1", "name": "Reader" }])
    );
    clear_subagent_run(dir, "agent-1", None).unwrap();
    let (_, after) =
        support::call(rig.state.clone(), "GET", "/history", Some(&rig.token), "").await;
    assert_eq!(after["subagents"], json!({ "active": 0, "items": [] }));
}

#[tokio::test]
async fn upload_delivery_id_replays_same_content_and_rejects_changes() {
    let rig = support::new_rig(None, None);
    let delivery = "a".repeat(32);
    let uri = format!("/upload?name=note.txt&caption=hello&deliveryId={delivery}");
    let upload = |uri: String, body: &'static [u8]| {
        let state = rig.state.clone();
        let token = rig.token.clone();
        async move {
            support::raw_call(
                state,
                "POST",
                &uri,
                Some(&token),
                Some("text/plain"),
                body.to_vec(),
            )
            .await
        }
    };
    let (status, bytes) = upload(uri.clone(), b"first").await;
    assert_eq!(
        status,
        StatusCode::ACCEPTED,
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    let first: Value = serde_json::from_slice(&bytes).unwrap();
    let first_path = first["path"].as_str().unwrap().to_owned();

    let (status, bytes) = upload(uri.clone(), b"first").await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["path"],
        first_path
    );
    assert_eq!(rig.events.since(0, 20).unwrap().len(), 1);
    for (target, body) in [
        (uri.clone(), &b"second"[..]),
        (
            format!("/upload?name=note.txt&caption=other&deliveryId={delivery}"),
            &b"first"[..],
        ),
    ] {
        let (status, bytes) = upload(target, body).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({ "error": "delivery_id_conflict" })
        );
    }
    let with_at = format!("/upload?name=note.txt&deliveryId={delivery}&at=123");
    assert_eq!(upload(with_at, b"first").await.0, StatusCode::BAD_REQUEST);
}

struct CatalogTransport {
    requests: Mutex<Vec<HttpRequest>>,
}

impl ProbeTransport for CatalogTransport {
    fn send<'a>(
        &'a self,
        request: HttpRequest,
        _: ProbeRequestOptions,
    ) -> BoxFuture<'a, Result<HttpResponse, String>> {
        self.requests.lock().unwrap().push(request.clone());
        let url = request.url;
        Box::pin(async move {
            let rows = if url.contains("opencode.ai") {
                json!({ "data": [{ "id": "free-chat", "cost": { "text": { "input": { "price": 0 }, "output": { "price": 0 } } } }] })
            } else {
                json!({ "data": [
                    { "id": "model-x", "context_window": 200000, "modalities": { "input": ["text", "image"] },
                      "supported_reasoning_levels": [{ "effort": "low" }, { "effort": "high" }], "supported_parameters": ["reasoning"] },
                    { "id": "decision-x", "type": "decision" }
                ] })
            };
            Ok(HttpResponse {
                status: 200,
                body: rows.to_string(),
            })
        })
    }
}

#[tokio::test]
async fn models_list_catalog_metadata_origins_labels_and_custom_models() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("providers.json"),
        json!({
            "config-prov": { "api": "openai-completions", "baseURL": "https://config.example.test/v1", "apiKeyEnv": "CONFIG_KEY" },
            "acct-prov": { "api": "openai-completions", "baseURL": "https://account.example.test/v1", "apiKeyEnv": "ACCT_KEY", "models": ["declared"] },
            "oc": { "api": "openai-completions", "baseURL": "https://opencode.ai/zen/v1", "apiKeyEnv": "OC_KEY" }
        })
        .to_string(),
    )
    .unwrap();
    kou::llm::credentials::register_source_credential(
        "acct-prov",
        &CredentialSource {
            connector: "codex".to_owned(),
            source: "codex:test".to_owned(),
            home: Some(dir.path().to_string_lossy().into_owned()),
        },
    );
    let transport = Arc::new(CatalogTransport {
        requests: Mutex::new(Vec::new()),
    });
    kou::gateway::connectors::set_connector_override(
        dir.path().to_string_lossy().into_owned(),
        transport,
    );
    let state = Arc::new(parity::base_state(Some(dir.path())));
    let body = json!({ "provider": "custom-key", "label": " Main ", "baseURL": "https://key.example.test/v1", "apiKey": "synthetic" }).to_string();
    let (status, _, _) = parity::raw(
        state.clone(),
        "PUT",
        "/providers/keyed",
        Some(parity::TOKEN),
        Some(("x-kou-host-token", parity::ADMIN)),
        &body,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, catalog) =
        parity::call(state.clone(), "GET", "/models", Some(parity::TOKEN), "").await;
    assert_eq!(status, StatusCode::OK, "{catalog}");
    let providers = catalog["providers"].as_array().unwrap();
    let find = |name: &str| providers.iter().find(|p| p["name"] == name).unwrap();
    let config = find("config-prov");
    assert_eq!(config["origin"], "config");
    assert_eq!(
        (
            config["models"][0]["id"].as_str(),
            config["models"][0]["context"].as_u64(),
            config["models"][0]["images"].as_bool(),
            config["models"][0]["reasoning"].as_bool()
        ),
        (
            Some("config-prov/model-x"),
            Some(200_000),
            Some(true),
            Some(true)
        )
    );
    assert_eq!(
        config["models"][0]["reasoningLevels"],
        json!(["low", "high"])
    );
    assert_eq!(config["decisionModels"], json!(["decision-x"]));
    assert_eq!(find("acct-prov")["origin"], "account");
    assert_eq!(
        find("acct-prov")["models"],
        json!([{ "id": "acct-prov/declared" }])
    );
    assert_eq!(
        (
            find("oc")["models"][0]["id"].as_str(),
            find("oc")["models"][0]["free"].as_bool()
        ),
        (Some("oc/free-chat"), Some(true))
    );
    let keyed = find("custom-key");
    assert_eq!(
        (
            keyed["origin"].as_str(),
            keyed["label"].as_str(),
            keyed["models"][0]["id"].as_str()
        ),
        (Some("key"), Some("Main"), Some("custom-key/model-x"))
    );

    let (status, _, _) = parity::raw(
        state.clone(),
        "POST",
        "/providers/custom-models",
        Some(parity::TOKEN),
        None,
        r#"{"provider":"custom-key","model":" vendor/new "}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let stored: Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("custom-models.json")).unwrap())
            .unwrap();
    assert_eq!(stored, json!({ "custom-key": ["vendor/new"] }));
    let (_, catalog) = parity::call(state.clone(), "GET", "/models", Some(parity::TOKEN), "").await;
    let providers = catalog["providers"].as_array().unwrap();
    let keyed = providers
        .iter()
        .find(|p| p["name"] == "custom-key")
        .unwrap();
    assert!(
        keyed["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|model| model["id"] == "custom-key/vendor/new" && model["custom"] == true)
    );
    let (status, _) = parity::call(
        state.clone(),
        "POST",
        "/providers/custom-models",
        Some(parity::TOKEN),
        r#"{"provider":"missing","model":"m"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, _) = parity::raw(
        state.clone(),
        "DELETE",
        "/providers/keyed",
        Some(parity::TOKEN),
        Some(("x-kou-host-token", parity::ADMIN)),
        r#"{"provider":"custom-key"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, catalog) = parity::call(state.clone(), "GET", "/models", Some(parity::TOKEN), "").await;
    assert!(
        !catalog["providers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["name"] == "custom-key")
    );
    let stored: Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("custom-models.json")).unwrap())
            .unwrap();
    assert!(stored.get("custom-key").is_none());
    kou::gateway::connectors::clear_connector_override();
    kou::llm::credentials::forget_provider("acct-prov");
}

#[test]
fn media_paths_and_strip_media_keep_multiline_text_and_spacing() {
    let text = "Hola MEDIA:/tmp/a.png\n\n\n\nchau  fin MEDIA:/tmp/b.jpg";
    assert_eq!(
        kou::gateway::http::media_paths(text),
        vec!["/tmp/a.png".to_owned(), "/tmp/b.jpg".to_owned()]
    );
    assert_eq!(kou::gateway::http::strip_media(text), "Hola\n\nchau  fin");
    assert_eq!(
        kou::gateway::http::strip_media("  uno  \n dos  "),
        "uno\n dos"
    );
    assert_eq!(
        kou::gateway::http::media_paths("xMEDIA:/no"),
        Vec::<String>::new()
    );
}

#[tokio::test]
async fn computer_status_uses_the_installed_provider() {
    forget_computer_status_provider();
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(parity::base_state(Some(dir.path())));
    let (status, body) = parity::call(
        state.clone(),
        "GET",
        "/computer/status",
        Some(parity::TOKEN),
        "",
    )
    .await;
    assert_eq!(
        (status, body),
        (
            StatusCode::OK,
            json!({ "active": false, "available": false })
        )
    );
    install_computer_status_provider(Arc::new(|| ComputerStatus {
        active: true,
        available: true,
    }));
    let (status, body) =
        parity::call(state, "GET", "/computer/status", Some(parity::TOKEN), "").await;
    assert_eq!(
        (status, body),
        (StatusCode::OK, json!({ "active": true, "available": true }))
    );
    forget_computer_status_provider();
}

#[test]
fn protocol_shapes_match_camel_case_and_question_rules() {
    let camel: PairRequest = serde_json::from_value(json!({ "publicKey": "key" })).unwrap();
    let snake: PairRequest = serde_json::from_value(json!({ "public_key": "key" })).unwrap();
    assert_eq!(
        (camel.public_key.as_deref(), snake.public_key.as_deref()),
        (Some("key"), Some("key"))
    );
    assert_eq!(
        serde_json::to_value(&camel).unwrap()["publicKey"],
        json!("key")
    );

    let empty: SettingsResponse = serde_json::from_value(json!({})).unwrap();
    assert!(matches!(empty, SettingsResponse::Empty(_)));
    assert_eq!(serde_json::to_value(&empty).unwrap(), json!({}));
    let snapshot: SettingsResponse = serde_json::from_value(json!({
        "voice": { "provider": "x", "voice": "v", "language": "en", "speed": 1.0 },
        "stt": { "provider": "local", "language": "", "hasKey": false }
    }))
    .unwrap();
    assert!(matches!(snapshot, SettingsResponse::Snapshot(_)));

    let notify = kou_protocol::NotifyInfoResponse {
        public_key: "k".to_owned(),
        instance_id: "i".to_owned(),
        relay: "r".to_owned(),
    };
    assert_eq!(
        serde_json::to_value(notify).unwrap(),
        json!({ "publicKey": "k", "instanceId": "i", "relay": "r" })
    );
    assert!(
        serde_json::from_value::<kou_protocol::NotifyRegisterRequest>(
            json!({ "token": "t", "key": "k" })
        )
        .is_ok()
    );
    assert!(
        serde_json::from_value::<kou_protocol::NotifyRegisterRequest>(
            json!({ "token": "t", "extra": 1 })
        )
        .is_err()
    );

    let question: QuestionEvent = serde_json::from_value(json!({
        "id": 1, "kind": "question", "at": 2, "question": "q", "options": [], "questions": [{ "question": "q" }]
    }))
    .unwrap();
    assert!(question.questions_are_valid());
    let groups = |n: usize| {
        (0..n)
            .map(|_| json!({ "question": "q" }))
            .collect::<Vec<_>>()
    };
    for (count, valid) in [(0, false), (5, true), (6, false)] {
        let event: QuestionEvent = serde_json::from_value(json!({
            "id": 1, "kind": "question", "at": 2, "question": "q", "options": [], "questions": groups(count)
        }))
        .unwrap();
        assert_eq!(event.questions_are_valid(), valid, "{count}");
    }

    let expired: QuestionDoneEvent =
        serde_json::from_value(json!({ "id": 1, "questionId": 2, "expired": true })).unwrap();
    assert_eq!(expired.expired, Some(true));
    assert!(
        serde_json::from_value::<QuestionDoneEvent>(
            json!({ "id": 1, "questionId": 2, "expired": false })
        )
        .is_err()
    );
    let hidden = QuestionDoneEvent {
        id: 1,
        session_id: None,
        question_id: Some(2),
        answer: None,
        expired: Some(false),
    };
    assert!(
        serde_json::to_value(hidden)
            .unwrap()
            .get("expired")
            .is_none()
    );

    let summary = SubagentsSummary {
        active: 1,
        items: vec![kou_protocol::SubagentItem {
            id: "a".to_owned(),
            name: "Reader".to_owned(),
        }],
    };
    assert_eq!(
        serde_json::to_value(summary).unwrap(),
        json!({ "active": 1, "items": [{ "id": "a", "name": "Reader" }] })
    );
}
