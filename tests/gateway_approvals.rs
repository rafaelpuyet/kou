// Push gateway flows: approvals with signature and expiry, questions over HTTP, and the
// per-session turn queue waiting for active turns and calls.
#[path = "gateway_support.rs"]
mod support;
use axum::http::StatusCode;
use ed25519_dalek::{Signer, SigningKey};
use kou::gateway::call::CallInfo;
use kou::gateway::push::approvals::APPROVAL_EXPIRED;
use kou::gateway::push::{ApprovalOutcome, ApprovalRequest, AskQuestion, ask, request_approval};
use kou::gateway::{TurnRequest, TurnRunner};
use kou_protocol::{ApprovalSide, NoticeCode, PushEvent, QuestionGroup};
use serde_json::json;
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;
use std::time::Duration;
use support::*;

struct InterruptibleRunner {
    started: Mutex<Vec<String>>,
    cancelled: Mutex<Vec<String>>,
    finished: Mutex<Vec<String>>,
}

impl InterruptibleRunner {
    fn new() -> std::sync::Arc<Self> {
        std::sync::Arc::new(InterruptibleRunner {
            started: Mutex::new(Vec::new()),
            cancelled: Mutex::new(Vec::new()),
            finished: Mutex::new(Vec::new()),
        })
    }
}

impl TurnRunner for InterruptibleRunner {
    fn run<'a>(&'a self, turn: TurnRequest) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        self.run_with_cancel(turn, kou::app::turn::TurnCancellation::new())
    }

    fn run_with_cancel<'a>(
        &'a self,
        turn: TurnRequest,
        cancel: kou::app::turn::TurnCancellation,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            self.started.lock().unwrap().push(turn.text.clone());
            if turn.text == "first" {
                cancel.cancelled().await;
                self.cancelled.lock().unwrap().push(turn.text.clone());
            }
            self.finished.lock().unwrap().push(turn.text);
        })
    }
}
#[tokio::test]
async fn approvals_record_once_and_no_answers_with_challenge_and_signature() {
    let signing = SigningKey::from_bytes(&[7u8; 32]);
    let public = base64_standard(signing.verifying_key().as_bytes());
    let rig = new_rig(Some(&public), None);
    let handle = request_approval(
        &rig.state,
        ApprovalRequest {
            tool: "exec".to_owned(),
            reason: "writes".to_owned(),
            args: Some(json!({
                "cmd": "rm -rf build",
                "token": "topsecret",
                "requiresDeviceSignature": true
            })),
            reason_code: Some(kou_protocol::ApprovalReasonCode::ToolAsk),
            ..Default::default()
        },
        None,
    )
    .unwrap();
    let event = handle.event.clone();
    assert_eq!(
        event.reason_code,
        Some(kou_protocol::ApprovalReasonCode::ToolAsk)
    );
    assert_eq!(event.request_id.len(), 16);
    assert_eq!(event.challenge.as_deref().map(str::len), Some(64));
    assert_eq!(event.requires_signature, Some(true));
    assert!(event.text.starts_with("exec: "), "{}", event.text);
    assert!(!event.text.contains("topsecret"));
    assert!(
        event
            .preview
            .as_deref()
            .unwrap_or("")
            .contains("[REDACTED]")
    );
    assert!(event.args.is_none(), "redacted arguments are not persisted");
    let (status, page) = call(
        rig.state.clone(),
        "GET",
        "/pending?since=0&epoch=test-epoch",
        Some(&rig.token),
        "",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let sent = &page["events"][0];
    assert_eq!(sent["kind"], "approval");
    assert_eq!(sent["requiresSignature"], true);
    assert!(sent["challenge"].as_str().is_some());
    assert!(sent.get("tool").is_none() && sent.get("args").is_none());
    let body = json!({ "requestId": event.request_id, "side": "always" }).to_string();
    let (status, error) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &body,
    )
    .await;
    assert_eq!(
        (status, error["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("approval_invalid_answer"))
    );
    let body = json!({ "requestId": event.request_id, "side": "once" }).to_string();
    let (status, error) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &body,
    )
    .await;
    assert_eq!(
        (status, error["error"].as_str(), error["code"].as_str()),
        (
            StatusCode::FORBIDDEN,
            Some("invalid or missing device signature"),
            Some("invalid_signature")
        )
    );
    let signature = base64_standard(
        &signing
            .sign(event.challenge.as_deref().unwrap().as_bytes())
            .to_bytes(),
    );
    let body = json!({
        "requestId": event.request_id,
        "side": "once",
        "signature": signature,
    })
    .to_string();
    let (status, accepted) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &body,
    )
    .await;
    assert_eq!((status, accepted), (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(handle.answer.await.unwrap(), ApprovalOutcome::Once);
    let request_id = event.request_id.clone();
    let done = rig
        .events
        .since(0, 20)
        .unwrap()
        .into_iter()
        .find(|item| {
            matches!(
                item,
                PushEvent::ApprovalDone(done) if done.request_id == request_id
            )
        })
        .expect("approval-done event");
    assert!(matches!(
        done,
        PushEvent::ApprovalDone(ref done) if done.side == ApprovalSide::Once
    ));
    let (status, missing) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &body,
    )
    .await;
    assert_eq!(
        (status, missing["code"].as_str()),
        (StatusCode::NOT_FOUND, Some("approval_not_found"))
    );
    let second = request_approval(
        &rig.state,
        ApprovalRequest {
            tool: "exec".to_owned(),
            reason: "lists".to_owned(),
            args: Some(json!({ "cmd": "ls" })),
            ..Default::default()
        },
        None,
    )
    .unwrap();
    let body = json!({ "requestId": second.event.request_id, "side": "no" }).to_string();
    let (status, accepted) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &body,
    )
    .await;
    assert_eq!((status, accepted), (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(second.answer.await.unwrap(), ApprovalOutcome::No);
    let done = rig
        .events
        .since(0, 20)
        .unwrap()
        .into_iter()
        .find(|event| {
            matches!(
                event,
                PushEvent::ApprovalDone(done) if done.request_id == second.event.request_id
            )
        })
        .expect("approval-done event");
    assert!(matches!(
        done,
        PushEvent::ApprovalDone(ref done) if done.side == ApprovalSide::No
    ));
}
#[tokio::test]
async fn an_expired_approval_resolves_once_with_notice_and_done() {
    let rig = new_rig(None, None);
    let handle = request_approval(
        &rig.state,
        ApprovalRequest {
            tool: "exec".to_owned(),
            reason: "lists".to_owned(),
            args: Some(json!({ "cmd": "ls" })),
            timeout_ms: Some(30),
            ..Default::default()
        },
        None,
    )
    .unwrap();
    let request_id = handle.event.request_id.clone();
    assert_eq!(handle.answer.await.unwrap(), ApprovalOutcome::Expired);
    let done = rig
        .events
        .since(0, 20)
        .unwrap()
        .into_iter()
        .find(|event| {
            matches!(
                event,
                PushEvent::ApprovalDone(done) if done.request_id == request_id
            )
        })
        .expect("approval-done event");
    match done {
        PushEvent::ApprovalDone(done) => {
            assert_eq!(done.reason.as_deref(), Some(APPROVAL_EXPIRED));
            assert_eq!(done.side, ApprovalSide::No);
        }
        other => panic!("expected approval-done, got {other:?}"),
    }
    let notice = rig
        .events
        .since(0, 20)
        .unwrap()
        .into_iter()
        .find_map(|event| match event {
            PushEvent::Notice(notice) => Some(notice),
            _ => None,
        })
        .expect("expired approval notice");
    assert_eq!(notice.code, Some(NoticeCode::ApprovalExpired));
    assert!(notice.text.contains(APPROVAL_EXPIRED));
    let (status, _) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &json!({ "requestId": request_id, "side": "once" }).to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
#[tokio::test]
async fn questions_answer_single_multiple_and_cancel_over_http() {
    let rig = new_rig(None, None);
    let asking = AskQuestion {
        question: "Where should the report go?".to_owned(),
        options: Some(vec!["Inbox".to_owned(), "Archive".to_owned()]),
        questions: None,
    };
    let first = ask(&rig.state, asking.clone(), None).unwrap();
    let duplicate = ask(&rig.state, asking, None).unwrap_err();
    assert!(duplicate.contains("A question is already pending"));
    let (status, page) = call(
        rig.state.clone(),
        "GET",
        "/pending?since=0&epoch=test-epoch",
        Some(&rig.token),
        "",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let question = &page["events"][0];
    assert_eq!(question["kind"], "question");
    assert_eq!(question["question"], "Where should the report go?");
    assert_eq!(question["options"], json!(["Inbox", "Archive"]));
    assert_eq!(question["sessionId"], "kou");
    assert!(question.get("expiresAt").is_none());
    for (body, expected) in [
        ("{", "Invalid JSON"),
        ("{}", "Invalid answer"),
        (r#"{"id":1,"answer":"x","extra":1}"#, "Invalid answer"),
        (r#"{"id":1,"cancel":false}"#, "Invalid answer"),
        (r#"{"id":1,"answers":[]}"#, "Invalid answer"),
    ] {
        let (status, error) =
            call(rig.state.clone(), "POST", "/answer", Some(&rig.token), body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(
            (error["error"].as_str(), error["code"].as_str()),
            (Some(expected), Some("invalid_request")),
            "{body}"
        );
    }
    let (status, _) = call(rig.state.clone(), "POST", "/answer", None, "{}").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let id = first.id;
    let (status, error) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &json!({ "id": id + 100, "answer": "x" }).to_string(),
    )
    .await;
    assert_eq!(
        (status, error["error"].as_str()),
        (
            StatusCode::NOT_FOUND,
            Some("No pending question with that id")
        )
    );
    let (status, error) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &json!({ "id": id, "answer": "   " }).to_string(),
    )
    .await;
    assert_eq!(
        (status, error["error"].as_str()),
        (
            StatusCode::BAD_REQUEST,
            Some("Expected one non-empty answer per question within the message limit")
        )
    );
    let (status, accepted) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &json!({ "id": id, "answer": "  Inbox  " }).to_string(),
    )
    .await;
    assert_eq!((status, accepted), (StatusCode::OK, json!({ "ok": true })));
    let done = rig
        .events
        .by_reference("question-done", &id.to_string())
        .unwrap()
        .unwrap();
    assert!(matches!(
        done,
        PushEvent::QuestionDone(ref done) if done.answer.as_deref() == Some("Inbox")
    ));
    let (status, _) = call(
        rig.state.clone(),
        "POST",
        "/answer",
        Some(&rig.token),
        &json!({ "id": id, "answer": "another" }).to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let grouped = new_rig(None, None);
    let multi = ask(
        &grouped.state,
        AskQuestion {
            question: "One".to_owned(),
            options: None,
            questions: Some(vec![
                QuestionGroup {
                    question: "One".to_owned(),
                    options: None,
                },
                QuestionGroup {
                    question: "Two".to_owned(),
                    options: None,
                },
            ]),
        },
        None,
    )
    .unwrap();
    for (answers, expected_status) in [
        (json!(["only"]), StatusCode::BAD_REQUEST),
        (json!(["a", "b"]), StatusCode::OK),
    ] {
        let (status, _) = call(
            grouped.state.clone(),
            "POST",
            "/answer",
            Some(&grouped.token),
            &json!({ "id": multi.id, "answers": answers }).to_string(),
        )
        .await;
        assert_eq!(status, expected_status);
    }
    let done = grouped
        .events
        .by_reference("question-done", &multi.id.to_string())
        .unwrap()
        .unwrap();
    assert!(matches!(
        done,
        PushEvent::QuestionDone(ref done) if done.answer.as_deref() == Some("1. a\n2. b")
    ));
    let cancel = ask(
        &grouped.state,
        AskQuestion {
            question: "Still there?".to_owned(),
            ..Default::default()
        },
        None,
    )
    .unwrap();
    let (status, accepted) = call(
        grouped.state.clone(),
        "POST",
        "/answer",
        Some(&grouped.token),
        &json!({ "id": cancel.id, "cancel": true }).to_string(),
    )
    .await;
    assert_eq!((status, accepted), (StatusCode::OK, json!({ "ok": true })));
    let done = grouped
        .events
        .by_reference("question-done", &cancel.id.to_string())
        .unwrap()
        .unwrap();
    assert!(matches!(
        done,
        PushEvent::QuestionDone(ref done) if done.answer.is_none() && done.expired.is_none()
    ));
}
#[tokio::test]
async fn a_new_message_cuts_the_turn_in_flight_and_runs_next() {
    let runner = InterruptibleRunner::new();
    let rig = new_rig(None, Some(runner.clone()));
    let (status, _) = call(
        rig.state.clone(),
        "POST",
        "/message",
        Some(&rig.token),
        r#"{"text":"first"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    until(|| runner.started.lock().unwrap().len() == 1).await;
    let (status, _) = call(
        rig.state.clone(),
        "POST",
        "/message",
        Some(&rig.token),
        r#"{"text":"second"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    until(|| {
        runner
            .finished
            .lock()
            .unwrap()
            .iter()
            .any(|text| text == "second")
    })
    .await;
    assert_eq!(*runner.cancelled.lock().unwrap(), vec!["first"]);
    assert_eq!(
        *runner.started.lock().unwrap(),
        vec!["first".to_owned(), "second".to_owned()]
    );
    assert_eq!(
        *runner.finished.lock().unwrap(),
        vec!["first".to_owned(), "second".to_owned()]
    );
}

#[tokio::test]
async fn messages_queue_during_a_turn_and_wait_for_the_call_to_end() {
    let runner = GateRunner::new();
    let rig = new_rig(None, Some(runner.clone()));
    let (status, _) = call(
        rig.state.clone(),
        "POST",
        "/message",
        Some(&rig.token),
        r#"{"text":"first"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    until(|| runner.calls().len() == 1).await;
    let (status, _) = call(
        rig.state.clone(),
        "POST",
        "/message",
        Some(&rig.token),
        r#"{"text":"second"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(runner.calls(), vec!["first"], "the second message waits");
    assert_eq!(rig.state.push_runtime().turns().queued("kou"), 1);
    runner.gate.add_permits(1);
    until(|| runner.calls().len() == 2).await;
    assert_eq!(runner.calls(), vec!["first", "second"]);
    let info = CallInfo {
        id: "call-00000000-0000-4000-8000-000000000000".to_owned(),
        device: "phone".to_owned(),
        session_id: Some("kou".to_owned()),
    };
    let connection = rig
        .state
        .calls
        .begin(rig.state.call_pipeline.as_ref(), info, false)
        .unwrap();
    assert!(rig.state.calls.session_in_call("kou"));
    let (status, _) = call(
        rig.state.clone(),
        "POST",
        "/message",
        Some(&rig.token),
        r#"{"text":"during call"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(runner.calls().len(), 2, "a call holds the session");
    rig.state
        .calls
        .disconnect(&connection.call_id, connection.generation, 1000);
    until(|| runner.calls().len() == 3).await;
    assert_eq!(runner.calls()[2], "during call");
}
