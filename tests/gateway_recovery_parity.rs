// Restored prompt parity: approval rehydration and re-execution, expiry, signatures, vault
// unlock, open questions and voice upload recovery on startup.
#[path = "gateway_support.rs"]
mod support;
use axum::http::StatusCode;
use ed25519_dalek::{Signer, SigningKey};
use futures_util::future::BoxFuture;
use kou::gateway::devices::now_ms;
use kou::gateway::push::recovery::{
    RecoveredApproval, RecoveryExecutor, forget_approval_recovery, install_approval_recovery,
};
use kou::gateway::push::voice_uploads::resume_voice_uploads;
use kou::gateway::push::{AskQuestion, ask};
use kou::session::TranscriptRole;
use kou::vault::create_pin_with_params;
use kou::vault::crypto::ScryptParams;
use kou_protocol::{
    ApprovalEvent, ApprovalSide, NoticeCode, PushEvent, QuestionEvent, QuestionGroup,
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use support::*;
#[derive(Clone)]
struct Recorder {
    runs: Arc<Mutex<Vec<RecoveredApproval>>>,
    outcome: Result<String, String>,
    prepare: Result<(), String>,
}
impl Recorder {
    fn new(result: &str) -> Arc<Self> {
        Self::with(Ok(result.to_owned()), Ok(()))
    }
    fn with(outcome: Result<String, String>, prepare: Result<(), String>) -> Arc<Self> {
        Arc::new(Recorder {
            runs: Arc::new(Mutex::new(Vec::new())),
            outcome,
            prepare,
        })
    }
    fn runs(&self) -> Vec<RecoveredApproval> {
        self.runs.lock().unwrap().clone()
    }
}
impl RecoveryExecutor for Recorder {
    fn prepare(&self, _event: &ApprovalEvent) -> Result<(), String> {
        self.prepare.clone()
    }
    fn run<'a>(&'a self, request: RecoveredApproval) -> BoxFuture<'a, Result<String, String>> {
        Box::pin(async move {
            self.runs.lock().unwrap().push(request);
            self.outcome.clone()
        })
    }
}
struct Guard(PathBuf);
impl Guard {
    fn install(dir: &Path, executor: Arc<dyn RecoveryExecutor>) -> Self {
        install_approval_recovery(dir, executor);
        Guard(dir.to_path_buf())
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        forget_approval_recovery(&self.0);
    }
}
fn payload(tool: &str, args: &Value) -> Value {
    json!({ "call": { "name": tool, "input": args }, "sessionId": "kou", "context": "saved-context" })
}
fn pending(
    request_id: &str,
    tool: &str,
    args: Value,
    recovery: Option<Value>,
    expires_at: i64,
) -> ApprovalEvent {
    let mut value = json!({
        "id": 0, "at": now_ms() - 1_000, "sessionId": "kou", "requestId": request_id,
        "text": format!("{tool}: run"), "options": [], "expiresAt": expires_at, "tool": tool, "args": args,
    });
    if let Some(recovery) = recovery {
        value["recovery"] = recovery;
    }
    serde_json::from_value(value).unwrap()
}
fn answer(request_id: &str, side: &str) -> String {
    json!({ "requestId": request_id, "side": side }).to_string()
}
async fn post(rig: &Rig, path: &str, body: &str) -> (StatusCode, Value) {
    call(rig.state.clone(), "POST", path, Some(&rig.token), body).await
}
async fn get(rig: &Rig, path: &str) -> (StatusCode, Value) {
    call(rig.state.clone(), "GET", path, Some(&rig.token), "").await
}
fn done(rig: &Rig, request_id: &str) -> Vec<kou_protocol::ApprovalDoneEvent> {
    rig.events
        .since(0, 200)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::ApprovalDone(done) if done.request_id == request_id => Some(done),
            _ => None,
        })
        .collect()
}
fn notices(rig: &Rig) -> Vec<kou_protocol::NoticeEvent> {
    rig.events
        .since(0, 200)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::Notice(notice) => Some(notice),
            _ => None,
        })
        .collect()
}
fn reason(notice: &kou_protocol::NoticeEvent) -> Option<String> {
    match notice.params.as_ref()?.get("reason")? {
        kou_protocol::TextParam::Text(reason) => Some(reason.clone()),
        _ => None,
    }
}
fn transcript_has(rig: &Rig, text: &str) -> bool {
    rig.sessions
        .load_transcript("kou")
        .unwrap()
        .iter()
        .any(|message| message.content.contains(text))
}
#[tokio::test]
async fn restored_approval_once_runs_executor_and_delivers_result() {
    let runner = RecordingRunner::new();
    let rig = new_rig(None, Some(runner.clone()));
    let executor = Recorder::new("tool-result-marker");
    let _guard = Guard::install(rig.dir.path(), executor.clone());
    let args = json!({ "command": "echo hi" });
    let recovery = payload("bash", &args);
    rig.events
        .append_new(PushEvent::Approval(pending(
            "req-once",
            "bash",
            args.clone(),
            Some(recovery.clone()),
            now_ms() + 60_000,
        )))
        .unwrap();
    let (status, history) = get(&rig, "/history").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(history["approvals"][0]["requestId"], "req-once");
    assert!(history["approvals"][0].get("recovery").is_none());
    let (status, accepted) = post(&rig, "/answer", &answer("req-once", "once")).await;
    assert_eq!((status, accepted), (StatusCode::OK, json!({ "ok": true })));
    until(|| executor.runs().len() == 1).await;
    let request = executor.runs()[0].clone();
    assert_eq!(
        (
            request.request_id.as_str(),
            request.tool.as_str(),
            &request.args,
            &request.recovery
        ),
        ("req-once", "bash", &args, &recovery)
    );
    until(|| runner.texts().iter().any(|text| text.contains("req-once"))).await;
    assert!(runner.texts()[0].starts_with("The result of the approved tool call req-once"));
    let events = done(&rig, "req-once");
    assert_eq!(
        (events.len(), events[0].side, events[0].reason.clone()),
        (1, ApprovalSide::Once, None)
    );
    assert!(notices(&rig).is_empty());
    assert!(
        rig.sessions
            .load_transcript("kou")
            .unwrap()
            .iter()
            .any(|message| {
                message.role == TranscriptRole::Tool
                    && message.content.contains("tool-result-marker")
            })
    );
    assert!(
        rig.sessions
            .load_transcript("kou")
            .unwrap()
            .iter()
            .any(|message| {
                message.role == TranscriptRole::User && message.name.as_deref() == Some("approval")
            })
    );
    let (status, _) = post(&rig, "/answer", &answer("req-once", "once")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
#[tokio::test]
async fn expired_restored_approval_closes_as_expired_without_running() {
    let rig = new_rig(None, None);
    let executor = Recorder::new("never");
    let _guard = Guard::install(rig.dir.path(), executor.clone());
    let args = json!({ "command": "echo hi" });
    rig.events
        .append_new(PushEvent::Approval(pending(
            "req-expired",
            "bash",
            args.clone(),
            Some(payload("bash", &args)),
            now_ms() - 500,
        )))
        .unwrap();
    let (status, history) = get(&rig, "/history").await;
    assert_eq!(
        (status, &history["approvals"]),
        (StatusCode::OK, &json!([]))
    );
    let events = done(&rig, "req-expired");
    assert_eq!(
        (events.len(), events[0].side, events[0].reason.as_deref()),
        (
            1,
            ApprovalSide::No,
            Some("The approval request expired without an answer")
        )
    );
    assert!(
        notices(&rig)
            .iter()
            .any(|notice| notice.code == Some(NoticeCode::ApprovalExpired))
    );
    assert!(executor.runs().is_empty());
    assert_eq!(
        post(&rig, "/answer", &answer("req-expired", "once"))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
}
#[tokio::test]
async fn restored_approval_without_recovery_closes_as_unavailable() {
    let rig = new_rig(None, None);
    forget_approval_recovery(rig.dir.path());
    let args = json!({ "command": "echo hi" });
    rig.events
        .append_new(PushEvent::Approval(pending(
            "req-unavailable",
            "bash",
            args.clone(),
            Some(payload("bash", &args)),
            now_ms() + 60_000,
        )))
        .unwrap();
    let _ = get(&rig, "/health").await;
    let events = done(&rig, "req-unavailable");
    assert_eq!(
        (events.len(), events[0].side, events[0].reason.as_deref()),
        (
            1,
            ApprovalSide::No,
            Some("Approval recovery is unavailable")
        )
    );
    let notice = notices(&rig).pop().expect("notice");
    assert_eq!(notice.code, Some(NoticeCode::ApprovalFailed));
    assert_eq!(reason(&notice).as_deref(), Some("recovery-unavailable"));
    let missing = new_rig(None, None);
    let executor = Recorder::new("never");
    let _guard = Guard::install(missing.dir.path(), executor.clone());
    missing
        .events
        .append_new(PushEvent::Approval(pending(
            "req-missing",
            "bash",
            args,
            None,
            now_ms() + 60_000,
        )))
        .unwrap();
    let _ = get(&missing, "/health").await;
    assert_eq!(
        done(&missing, "req-missing")[0].reason.as_deref(),
        Some("The saved approval is missing its tool call")
    );
    assert!(executor.runs().is_empty());
    let unavailable = new_rig(None, None);
    let executor = Recorder::with(
        Ok("unused".to_owned()),
        Err("Tool \"bash\" is no longer available".to_owned()),
    );
    let _guard = Guard::install(unavailable.dir.path(), executor);
    let args = json!({ "command": "echo hi" });
    unavailable
        .events
        .append_new(PushEvent::Approval(pending(
            "req-gone",
            "bash",
            args.clone(),
            Some(payload("bash", &args)),
            now_ms() + 60_000,
        )))
        .unwrap();
    let _ = get(&unavailable, "/health").await;
    assert_eq!(
        done(&unavailable, "req-gone")[0].reason.as_deref(),
        Some("Tool \"bash\" is no longer available")
    );
}
#[tokio::test]
async fn restored_approval_failure_emits_the_tool_failed_notice() {
    let runner = RecordingRunner::new();
    let rig = new_rig(None, Some(runner.clone()));
    let executor = Recorder::with(Err("Blocked by policy".to_owned()), Ok(()));
    let _guard = Guard::install(rig.dir.path(), executor);
    let args = json!({ "command": "echo hi" });
    rig.events
        .append_new(PushEvent::Approval(pending(
            "req-failed",
            "bash",
            args.clone(),
            Some(payload("bash", &args)),
            now_ms() + 60_000,
        )))
        .unwrap();
    let _ = get(&rig, "/health").await;
    assert_eq!(
        post(&rig, "/answer", &answer("req-failed", "once")).await.0,
        StatusCode::OK
    );
    until(|| !notices(&rig).is_empty()).await;
    let notice = notices(&rig).pop().unwrap();
    assert_eq!(
        (
            notice.code,
            notice.text.as_str(),
            reason(&notice).as_deref()
        ),
        (
            Some(NoticeCode::ApprovalFailed),
            "Approval req-failed: Blocked by policy",
            Some("tool-failed")
        )
    );
    let events = done(&rig, "req-failed");
    assert_eq!((events.len(), events[0].side), (1, ApprovalSide::Once));
    until(|| runner.texts().len() == 1).await;
    assert!(transcript_has(&rig, "Blocked by policy"));
}
#[tokio::test]
async fn restored_approval_respects_signature_and_vault_unlock() {
    let signing = SigningKey::from_bytes(&[7u8; 32]);
    let public = base64_standard(signing.verifying_key().as_bytes());
    let rig = new_rig(Some(&public), None);
    let executor = Recorder::new("signed-ok");
    let _guard = Guard::install(rig.dir.path(), executor.clone());
    let args = json!({ "command": "echo hi" });
    let mut event = pending(
        "req-signed",
        "bash",
        args.clone(),
        Some(payload("bash", &args)),
        now_ms() + 60_000,
    );
    event.challenge = Some("challenge-restored".to_owned());
    event.requires_signature = Some(true);
    rig.events.append_new(PushEvent::Approval(event)).unwrap();
    let (_, history) = get(&rig, "/history").await;
    assert_eq!(
        (
            history["approvals"][0]["challenge"].as_str(),
            history["approvals"][0]["requiresSignature"].as_bool()
        ),
        (Some("challenge-restored"), Some(true))
    );
    let (status, error) = post(&rig, "/answer", &answer("req-signed", "once")).await;
    assert_eq!(
        (status, error["code"].as_str()),
        (StatusCode::FORBIDDEN, Some("invalid_signature"))
    );
    assert!(executor.runs().is_empty());
    let signature = base64_standard(&signing.sign(b"challenge-restored").to_bytes());
    let body = json!({ "requestId": "req-signed", "side": "once", "signature": signature });
    assert_eq!(
        post(&rig, "/answer", &body.to_string()).await.0,
        StatusCode::OK
    );
    until(|| executor.runs().len() == 1).await;
    assert_eq!(
        executor.runs()[0].event.challenge.as_deref(),
        Some("challenge-restored")
    );
    let vault = new_rig(None, None);
    create_pin_with_params(
        vault.dir.path(),
        "123456",
        &ScryptParams {
            n: 1_024,
            r: 8,
            p: 1,
        },
    )
    .unwrap();
    let vault_executor = Recorder::new("vault-ok");
    let _guard = Guard::install(vault.dir.path(), vault_executor.clone());
    let args = json!({ "action": "fill" });
    let mut event = pending(
        "req-vault",
        "exec",
        args.clone(),
        Some(payload("exec", &args)),
        now_ms() + 60_000,
    );
    event.requires_vault_unlock = Some(true);
    event.at = now_ms() + 1_000;
    vault.events.append_new(PushEvent::Approval(event)).unwrap();
    let _ = get(&vault, "/health").await;
    let (status, error) = post(&vault, "/answer", &answer("req-vault", "once")).await;
    assert_eq!(
        (status, error["code"].as_str()),
        (StatusCode::LOCKED, Some("vault_locked"))
    );
    assert!(vault_executor.runs().is_empty());
    assert_eq!(
        post(&vault, "/answer", &answer("req-vault", "no")).await.0,
        StatusCode::OK
    );
    until(|| transcript_has(&vault, "approval denied (exec)")).await;
    assert!(vault_executor.runs().is_empty());
}
#[tokio::test]
async fn open_questions_survive_recovery_and_answers_dispatch_a_turn() {
    let runner = RecordingRunner::new();
    let rig = new_rig(None, Some(runner.clone()));
    rig.events
        .append_new(PushEvent::Question(QuestionEvent {
            id: 0,
            at: now_ms(),
            session_id: Some("kou".to_owned()),
            question: "Where should it go?".to_owned(),
            options: vec!["Inbox".to_owned()],
            questions: Some(vec![QuestionGroup {
                question: "Where should it go?".to_owned(),
                options: Some(vec!["Inbox".to_owned()]),
            }]),
            expires_at: None,
        }))
        .unwrap();
    let _ = get(&rig, "/health").await;
    assert!(
        rig.events
            .since(0, 100)
            .unwrap()
            .iter()
            .all(|event| !matches!(event, PushEvent::QuestionDone(_)))
    );
    let body = json!({ "id": 1, "answers": ["Inbox"] }).to_string();
    assert_eq!(post(&rig, "/answer", &body).await.0, StatusCode::OK);
    until(|| runner.texts().len() == 1).await;
    assert_eq!(runner.texts()[0], "Where should it go?\nInbox");
    let asked = ask(
        &rig.state,
        AskQuestion {
            question: "Still open?".to_owned(),
            ..Default::default()
        },
        None,
    )
    .unwrap();
    assert!(asked.id > 1);
}
#[tokio::test]
async fn resume_voice_uploads_processes_pending_uploads_once_and_is_idempotent() {
    let runner = RecordingRunner::new();
    let rig = new_rig(None, Some(runner.clone()));
    rig.state
        .push_runtime()
        .set_transcriber(Arc::new(|bytes, name| {
            name.ends_with(".wav")
                .then(|| format!("heard {}", bytes.len()))
        }));
    let write_pending = |id: &str| {
        let dir = rig.dir.path();
        std::fs::create_dir_all(dir.join("push/voice-uploads")).unwrap();
        std::fs::create_dir_all(dir.join("inbox")).unwrap();
        std::fs::write(
            dir.join("inbox").join(format!("{id}-voice.wav")),
            [82u8, 73, 70, 70],
        )
        .unwrap();
        std::fs::write(
            dir.join("push/voice-uploads").join(format!("{id}.json")),
            json!({ "name": "voice.wav", "caption": "note", "sessionId": "kou" }).to_string(),
        )
        .unwrap();
    };
    let first = "a".repeat(32);
    let second = "b".repeat(32);
    write_pending(&first);
    write_pending(&second);
    resume_voice_uploads(&rig.state);
    resume_voice_uploads(&rig.state);
    until(|| runner.texts().len() == 2).await;
    for id in [&first, &second] {
        assert!(
            !rig.dir
                .path()
                .join("push/voice-uploads")
                .join(format!("{id}.json"))
                .exists()
        );
    }
    assert!(
        runner
            .texts()
            .iter()
            .all(|text| text.contains("(transcribed)]: heard 4 note"))
    );
    resume_voice_uploads(&rig.state);
    tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    assert_eq!(runner.texts().len(), 2);
    let idle = new_rig(None, None);
    let path = idle
        .dir
        .path()
        .join("push/voice-uploads")
        .join(format!("{}.json", "c".repeat(32)));
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(
        &path,
        json!({ "name": "voice.wav", "caption": "" }).to_string(),
    )
    .unwrap();
    resume_voice_uploads(&idle.state);
    tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    assert!(path.exists());
}
