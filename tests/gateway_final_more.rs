// Final gateway parity flows: live setup state, prompt recovery, clarification dispatch and
// the remaining server administration routes.
#[path = "gateway_final_helpers.rs"]
mod helpers;
#[path = "gateway_support.rs"]
mod support;

use axum::http::StatusCode;
use kou::gateway::devices::now_ms;
use kou::gateway::push::{AskQuestion, ask};
use kou_protocol::{
    ApprovalEvent, ApprovalSide, HandoffEvent, HandoffStatus, NoticeCode, PushEvent,
};
use serde_json::json;

use helpers::*;

#[tokio::test]
async fn setup_reports_configured_model_and_live_download_states() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("kou.config.json"),
        json!({ "modelProfiles": { "default": { "name": "Default", "primary": { "provider": "openai", "model": "chat-model" } } } }).to_string(),
    )
    .unwrap();
    let state = full_state(dir.path(), None);
    let (status, initial) = json_call(state.clone(), "GET", "/setup", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(initial["step"], "sessions");
    assert_eq!(initial["model"]["provider"], "openai");
    assert_eq!(initial["model"]["model"], "chat-model");
    let ids: Vec<&str> = initial["downloads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["tts", "stt", "embedder", "reranker"]);
    let (status, _) = json_call(state.clone(), "POST", "/memory/prepare", Some(TOKEN), "{}").await;
    assert_eq!(status, StatusCode::OK);
    let (_, after) = json_call(state.clone(), "GET", "/setup", Some(TOKEN), "").await;
    for download in after["downloads"].as_array().unwrap() {
        assert!(matches!(
            download["state"].as_str(),
            Some("idle" | "downloading" | "ready" | "error")
        ));
    }
}

#[tokio::test]
async fn recovery_closes_open_prompts_and_question_answers_dispatch_a_turn() {
    let rig = support::new_rig(None, None);
    let now = now_ms();
    let base = ApprovalEvent {
        id: 0,
        at: now - 1000,
        session_id: Some("kou".to_owned()),
        call_id: None,
        request_id: "req-expired".to_owned(),
        text: "old".to_owned(),
        options: Vec::new(),
        expires_at: now - 500,
        challenge: None,
        requires_signature: None,
        requires_vault_unlock: None,
        tool: Some("exec".to_owned()),
        args: None,
        recovery: None,
        reason_code: None,
        reason_params: None,
        preview: None,
        details: None,
        details_shortened: None,
        recipients_shortened: None,
        designing: None,
        vault: None,
    };
    rig.events
        .append_new(PushEvent::Approval(base.clone()))
        .unwrap();
    rig.events
        .append_new(PushEvent::Approval(ApprovalEvent {
            id: 0,
            at: now,
            request_id: "req-open".to_owned(),
            text: "open".to_owned(),
            expires_at: now + 60_000,
            ..base
        }))
        .unwrap();
    rig.events
        .append_new(PushEvent::Handoff(HandoffEvent {
            id: 0,
            at: now,
            session_id: Some("kou".to_owned()),
            call_id: None,
            handoff_id: "handoff-open".to_owned(),
            message: "take over".to_owned(),
            expires_at: now + 60_000,
        }))
        .unwrap();
    let _ = json_call(rig.state.clone(), "GET", "/health", None, "").await;
    let events = rig.events.since(0, 100).unwrap();
    let done: Vec<&kou_protocol::ApprovalDoneEvent> = events
        .iter()
        .filter_map(|event| match event {
            PushEvent::ApprovalDone(done) => Some(done),
            _ => None,
        })
        .collect();
    let expired_done = done
        .iter()
        .find(|item| item.request_id == "req-expired")
        .unwrap();
    assert_eq!(
        (expired_done.side, expired_done.reason.as_deref()),
        (
            ApprovalSide::No,
            Some("The approval request expired without an answer")
        )
    );
    let open_done = done
        .iter()
        .find(|item| item.request_id == "req-open")
        .unwrap();
    assert_eq!(
        open_done.reason.as_deref(),
        Some("Approval recovery is unavailable")
    );
    let handoff_done = events
        .iter()
        .find_map(|event| match event {
            PushEvent::HandoffDone(done) => Some(done),
            _ => None,
        })
        .unwrap();
    assert_eq!(handoff_done.status, HandoffStatus::Expired);
    assert!(events.iter().any(|event| matches!(event, PushEvent::Notice(notice) if notice.code == Some(NoticeCode::ApprovalExpired))));
    assert!(events.iter().any(|event| matches!(event, PushEvent::Notice(notice) if notice.code == Some(NoticeCode::ApprovalFailed))));

    let runner = CaptureRunner::new();
    let answering = support::new_rig(None, Some(runner.clone()));
    let asked = ask(
        &answering.state,
        AskQuestion {
            question: "Where should it go?".to_owned(),
            options: Some(vec!["Inbox".to_owned()]),
            questions: None,
        },
        None,
    )
    .unwrap();
    let (status, _) = json_call(
        answering.state.clone(),
        "POST",
        "/answer",
        Some(&answering.token),
        &json!({ "id": asked.id, "answer": " Inbox " }).to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    support::until(|| runner.texts().len() == 1).await;
    assert_eq!(runner.texts()[0], "Where should it go?\nInbox");
    let stored = answering.events.since(0, 50).unwrap();
    assert!(stored.iter().any(
        |event| matches!(event, PushEvent::User(user) if user.text == "Where should it go?\nInbox")
    ));
    let (_, history) = json_call(
        answering.state.clone(),
        "GET",
        "/history?limit=20",
        Some(&answering.token),
        "",
    )
    .await;
    assert!(!history.to_string().contains("Where should it go?\\nInbox"));
}

#[tokio::test]
async fn extra_server_routes_and_auth_contracts() {
    let dir = tempfile::tempdir().unwrap();
    let state = full_state(dir.path(), None);
    let (status, _) = json_call(state.clone(), "GET", "/update", None, "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, update) = json_call(state.clone(), "GET", "/update", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(update["current"], env!("CARGO_PKG_VERSION"));
    assert_eq!(
        (
            update["available"].as_bool(),
            update["canUpdate"].as_bool(),
            update["state"].as_str()
        ),
        (Some(false), Some(false), Some("idle"))
    );
    let (status, _, _) = raw(
        state.clone(),
        "GET",
        "/update",
        None,
        Some(("x-kou-host-token", "wrong")),
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, update_error) = json_call(state.clone(), "POST", "/update", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(update_error["error"], "No update is available.");
    let (status, computer) =
        json_call(state.clone(), "GET", "/computer/status", Some(TOKEN), "").await;
    assert_eq!(
        (status, computer),
        (
            StatusCode::OK,
            json!({ "active": false, "available": false })
        )
    );
    let (status, _) = json_call(state.clone(), "GET", "/tunnel", Some(TOKEN), "").await;
    assert_eq!(status, StatusCode::OK);
    let (status, tunnel) = json_call(
        state.clone(),
        "POST",
        "/tunnel",
        Some(TOKEN),
        r#"{"enabled":true}"#,
    )
    .await;
    assert_eq!(
        (status, tunnel["enabled"].as_bool()),
        (StatusCode::OK, Some(true))
    );
    let (status, probe_bad) = json_call(
        state.clone(),
        "POST",
        "/providers/probe",
        Some(TOKEN),
        r#"{"baseURL":"http://example.com","model":"m"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(probe_bad["error"], "the address is not valid");
    let (status, missing_model) = json_call(
        state.clone(),
        "POST",
        "/providers/probe",
        Some(TOKEN),
        r#"{"baseURL":"https://api.example.test/v1"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(missing_model["error"], "missing model");
    let (status, models_bad) = json_call(
        state.clone(),
        "POST",
        "/providers/models",
        Some(TOKEN),
        r#"{"baseURL":"not a url"}"#,
    )
    .await;
    assert_eq!(
        (status, models_bad["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("the address is not valid"))
    );
    let (status, _) = json_call(state.clone(), "POST", "/devices/key", None, "{}").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = raw(
        state,
        "PUT",
        "/providers/keyed",
        Some(TOKEN),
        Some(("content-type", "application/json")),
        br#"{"provider":"custom","baseURL":"https://api.example.test/v1","apiKey":"k"}"#.to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}
