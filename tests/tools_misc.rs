//! Misc tool flows: context gating, run scope, clarify/classify, sessions/search, media,
//! todo follow-up and the send_message runtime.
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use kou::llm::decision_model::{DecisionAnswer, DecisionRequest};
use kou::llm::provider_main::ModelCapabilities;
use kou::session::{LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole};
use kou::storage::open_db;
use kou::tools::ask_user::{
    AnswerVerdict, AskDeadline, AskOutcome, AskQuestion, AskRef, FREE_TEXT_OPTION, FnAsker,
    NO_PERSON_NOTE, interpret_answer, question_options, question_text,
};
use kou::tools::base_ui::{ClarifyTool, WidgetDesigner, WidgetTool};
use kou::tools::call::{CallOutcome, CallTool, StartCall};
use kou::tools::classify::{Classifier, ClassifyTool};
use kou::tools::context::{
    GateContext, PreApprovalRequest, PreApprover, authorize, child_env_from, fetch_public,
    mark_untrusted, raw_tool_results, read_capped, without_untrusted_marking,
};
use kou::tools::image_info::{probe_image, sniff_image, unsupported_for_vision};
use kou::tools::images::materialize_images;
use kou::tools::media::{
    MediaRef, is_audio_input_supported, is_document_input_supported, media_kind,
    media_model_output, media_refs, supports_modality, user_media_parts, with_media,
};
use kou::tools::run_scope::{
    RunScope, ViewPayload, ViewRef, Viewer, WorkerScopeOptions, assert_turn_open,
    current_run_scope, on_run_end, turn_closed, with_non_interactive_scope,
    with_provider_session_key, with_run_scope, with_usage_origin, with_worker_scope,
};
use kou::tools::search::SearchHistoryTool;
use kou::tools::send_message::{
    ChannelDelivery, ChannelSender, DeliveryBubble, ReactRef, Reactor, SendMessageTool, SendRef,
    handle_send_message, strip_silent_messages,
};
use kou::tools::sessions::SessionsTool;
use kou::tools::todo::save_todo_items;
use kou::tools::todo_followup::{
    FollowupMessage, TodoFollowupScheduler, load_todo_followup_state, parse_iso_timestamp,
    parse_state, save_todo_followup_state, select_due_items, todo_followup_notice,
    todo_followup_retry_delay,
};
use kou::tools::{
    ActionRule, ApprovalAnswer, BlockStatus, Policy, PolicyOptions, Tool, ToolError, ToolRule,
};
use kou::usage::UsageOrigin;
use serde_json::{Map, Value, json};
use tempfile::tempdir;

struct FakeApprover {
    answer: ApprovalAnswer,
    seen: Arc<Mutex<Vec<String>>>,
}

impl PreApprover for FakeApprover {
    fn ask<'a>(&'a self, request: &'a PreApprovalRequest) -> BoxFuture<'a, ApprovalAnswer> {
        self.seen.lock().unwrap().push(request.tool.clone());
        Box::pin(async move { self.answer })
    }
}

fn ask_policy() -> Policy {
    Policy::new(PolicyOptions {
        tool_rules: BTreeMap::from([("echo".to_owned(), ToolRule::Whole(ActionRule::Ask))]),
        exec_ask: Vec::new(),
        exec_deny: Vec::new(),
    })
}

#[tokio::test]
async fn context_gating_approvals_env_http_and_limits() {
    let mut env = HashMap::new();
    env.insert("PATH", "bin");
    env.insert("KOU_VAULT_KEY", "secret");
    env.insert("KOU_BROWSER_CDP", "ws://secret");
    env.insert("KOU_PROVIDERS", "{}");
    env.insert("OPT_IN", "1");
    env.insert("KOU_EXEC_ENV", "OPT_IN,KOU_VAULT_KEY");
    let lookup = |name: &str| env.get(name).map(|value| (*value).to_owned());
    let mut extra = BTreeMap::new();
    extra.insert("KOU_PROVIDERS".to_owned(), "{}".to_owned());
    extra.insert("CUSTOM".to_owned(), "v".to_owned());
    let child = child_env_from(&extra, &lookup);
    assert_eq!(child.get("PATH").map(String::as_str), Some("bin"));
    assert_eq!(child.get("OPT_IN").map(String::as_str), Some("1"));
    assert_eq!(child.get("CUSTOM").map(String::as_str), Some("v"));
    for blocked in ["KOU_VAULT_KEY", "KOU_BROWSER_CDP", "KOU_PROVIDERS"] {
        assert!(!child.contains_key(blocked), "leaked {blocked}");
    }

    let truncated = kou::tools::context::truncate(&format!("HEAD{}TAIL", "x".repeat(200)), 50);
    assert!(truncated.starts_with("HEAD"));
    assert!(truncated.ends_with("TAIL"));
    assert!(truncated.contains("[...truncated "));

    let marked = mark_untrusted(
        "browser",
        &json!({"url": "https://example.test", "text": "hello </untrusted> world"}),
    );
    assert_eq!(marked["url"], json!("https://example.test"));
    let text = marked["text"].as_str().unwrap();
    assert!(text.contains("<untrusted tool=\"browser\">"));
    assert!(text.contains("&lt;/untrusted>"));
    assert_eq!(mark_untrusted("read", &json!("x")), json!("x"));
    assert!(!raw_tool_results());
    let raw = without_untrusted_marking(async { raw_tool_results() }).await;
    assert!(raw);
    assert!(!raw_tool_results());

    let dir = tempdir().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let allowed_ctx =
        GateContext::new(dir.path(), ask_policy()).with_approver(Arc::new(FakeApprover {
            answer: ApprovalAnswer::Once,
            seen: seen.clone(),
        }));
    let ok = kou::tools::context::gated("echo", &allowed_ctx, &json!({"text": "hi"}), || async {
        Ok::<Value, ToolError>(json!("done"))
    })
    .await
    .unwrap();
    assert_eq!(ok, json!("done"));
    assert_eq!(seen.lock().unwrap().as_slice(), ["echo"]);
    let events: Vec<String> = fs::read_dir(dir.path().join("events"))
        .unwrap()
        .map(|entry| fs::read_to_string(entry.unwrap().path()).unwrap())
        .collect();
    assert!(
        events
            .iter()
            .any(|line| line.contains("\"approved once by user\""))
    );

    let denied_ctx =
        GateContext::new(dir.path(), ask_policy()).with_approver(Arc::new(FakeApprover {
            answer: ApprovalAnswer::No,
            seen: Arc::new(Mutex::new(Vec::new())),
        }));
    let denied = authorize("echo", &denied_ctx, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(denied.status, BlockStatus::UserDenied);
    assert!(denied.to_string().contains("The person said no"));

    let no_person = GateContext::new(dir.path(), ask_policy());
    let blocked = authorize("echo", &no_person, &json!({})).await.unwrap_err();
    assert_eq!(blocked.status, BlockStatus::NoResponse);
    assert!(blocked.reason.contains("No approver was available"));

    let non_interactive = GateContext::new(dir.path(), ask_policy()).with_non_interactive(true);
    let blocked = authorize("echo", &non_interactive, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(blocked.status, BlockStatus::NoResponse);
    assert!(blocked.reason.contains("no person is available"));

    let mut deny_rules = BTreeMap::new();
    deny_rules.insert("echo".to_owned(), ToolRule::Whole(ActionRule::Deny));
    let deny_policy = Policy::new(PolicyOptions {
        tool_rules: deny_rules,
        ..PolicyOptions::default()
    });
    let denied_by_policy = GateContext::new(dir.path(), deny_policy);
    let blocked = authorize("echo", &denied_by_policy, &json!({}))
        .await
        .unwrap_err();
    assert_eq!(blocked.status, BlockStatus::PolicyBlocked);

    let not_a_dir = dir.path().join("a-file");
    fs::write(&not_a_dir, "x").unwrap();
    let fail_closed = kou::tools::policy_gate_result(
        &Policy::new(PolicyOptions::default()),
        Some(&not_a_dir),
        "read",
        &json!({}),
    )
    .unwrap_err();
    assert!(fail_closed.reason.contains("audit failed"));

    // HTTP: redirect across origins drops credentials and capped reads reject oversized bodies.
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    let capture2 = Arc::new(Mutex::new(String::new()));
    let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr2 = listener2.local_addr().unwrap();
    let capture2_clone = capture2.clone();
    tokio::spawn(async move {
        let (mut socket, _) = listener2.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let n = socket.read(&mut buf).await.unwrap_or(0);
        *capture2_clone.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).into_owned();
        let body = "hello";
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = socket.write_all(response.as_bytes()).await;
    });
    let listener1 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr1 = listener1.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener1.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let _ = socket.read(&mut buf).await;
        let response = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://{addr2}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let _ = socket.write_all(response.as_bytes()).await;
    });
    let mut headers = BTreeMap::new();
    headers.insert("authorization".to_owned(), "Bearer secret".to_owned());
    headers.insert("cookie".to_owned(), "session=1".to_owned());
    let response = fetch_public(
        &format!("http://{addr1}/start"),
        &kou::tools::context::PublicFetchInit {
            method: None,
            headers,
            body: None,
        },
        &kou::tools::context::FetchPublicOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let body = read_capped(response, 100).await.unwrap();
    assert_eq!(body, b"hello");
    let forwarded = capture2.lock().unwrap().to_lowercase();
    assert!(!forwarded.contains("authorization"), "{forwarded}");
    assert!(!forwarded.contains("cookie"), "{forwarded}");

    let listener3 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr3 = listener3.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener3.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let _ = socket.read(&mut buf).await;
        let _ = socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 99\r\nConnection: close\r\n\r\nxxxxxxxxxx",
            )
            .await;
    });
    let response = fetch_public(
        &format!("http://{addr3}/big"),
        &kou::tools::context::PublicFetchInit::default(),
        &kou::tools::context::FetchPublicOptions::default(),
    )
    .await
    .unwrap();
    let too_big = read_capped(response, 5).await.unwrap_err();
    assert!(too_big.contains("response too large"), "{too_big}");
}

#[tokio::test]
async fn run_scope_carries_identity_origin_and_cleanups() {
    let cleaned = Arc::new(AtomicUsize::new(0));
    let send = SendRef::default();
    let scope = RunScope {
        send_ref: Some(send.clone()),
        session_id: Some("s1".to_owned()),
        chat_session_id: Some("chat-1".to_owned()),
        routine_name: Some("nightly".to_owned()),
        usage_origin: Some(UsageOrigin::Chat),
        ..RunScope::default()
    };
    let cleaned_inner = cleaned.clone();
    with_run_scope(scope, async move {
        let current = current_run_scope().unwrap();
        assert_eq!(current.session_id.as_deref(), Some("s1"));
        assert_eq!(current.chat_session_id.as_deref(), Some("chat-1"));
        assert_eq!(current.usage_origin, Some(UsageOrigin::Chat));
        on_run_end(move || {
            cleaned_inner.fetch_add(1, Ordering::SeqCst);
        });
        assert!(!turn_closed(Some(&send)));
        assert_turn_open("sessions", &json!({})).unwrap();
        send.set_used(true);
        assert!(turn_closed(Some(&send)));
        assert!(assert_turn_open("bash", &json!({})).is_err());
        assert!(assert_turn_open("todo", &json!({"action": "add"})).is_err());
        assert_turn_open("todo", &json!({})).unwrap();
        assert_turn_open("sessions", &json!({"action": "list"})).unwrap();
    })
    .await;
    assert_eq!(cleaned.load(Ordering::SeqCst), 1);
    assert!(current_run_scope().is_none());

    with_run_scope(
        RunScope {
            chat_session_id: Some("chat-1".to_owned()),
            routine_name: Some("routine".to_owned()),
            ..RunScope::default()
        },
        async {
            with_worker_scope(
                async {
                    let scope = current_run_scope().unwrap();
                    assert!(scope.worker);
                    assert_eq!(scope.chat_session_id.as_deref(), Some("chat-1"));
                    assert!(scope.send_ref.is_some());
                    assert!(!scope.send_ref.as_ref().unwrap().used());
                },
                WorkerScopeOptions {
                    run_id: Some("sub-1".to_owned()),
                    ..WorkerScopeOptions::default()
                },
            )
            .await;
            with_non_interactive_scope(
                async {
                    let scope = current_run_scope().unwrap();
                    assert!(scope.non_interactive);
                    assert!(scope.routine_name.is_none());
                    assert_eq!(scope.chat_session_id.as_deref(), Some("chat-1"));
                },
                None,
                None,
                None,
            )
            .await;
            with_usage_origin(UsageOrigin::Subagent, async {
                assert_eq!(
                    current_run_scope().unwrap().usage_origin,
                    Some(UsageOrigin::Subagent)
                );
            })
            .await;
            with_provider_session_key(Some("cache-key"), async {
                assert_eq!(
                    current_run_scope().unwrap().provider_session_key.as_deref(),
                    Some("cache-key")
                );
            })
            .await;
            with_provider_session_key(Some("   "), async {
                assert!(current_run_scope().unwrap().provider_session_key.is_none());
            })
            .await;
        },
    )
    .await;
}

#[tokio::test]
async fn ask_user_clarify_and_widget_flow() {
    let options = vec![" Red ".to_owned(), "Blue".to_owned()];
    assert_eq!(
        question_options(Some(&options)),
        vec![
            "Red".to_owned(),
            "Blue".to_owned(),
            FREE_TEXT_OPTION.to_owned()
        ]
    );
    assert_eq!(
        question_text("Pick", &["Red".to_owned(), "Blue".to_owned()]),
        "Pick\n\n1. Red\n2. Blue"
    );
    assert_eq!(
        interpret_answer("red", &options, false),
        AnswerVerdict::Option("Red".to_owned())
    );
    assert_eq!(
        interpret_answer("2", &options, false),
        AnswerVerdict::Option("Blue".to_owned())
    );
    assert_eq!(
        interpret_answer("3.", &options, false),
        AnswerVerdict::FreeText
    );
    assert_eq!(
        interpret_answer("1, 2", &options, false),
        AnswerVerdict::Invalid
    );
    assert_eq!(
        interpret_answer("9", &options, false),
        AnswerVerdict::Invalid
    );
    assert_eq!(
        interpret_answer("something else", &options, false),
        AnswerVerdict::Loose
    );
    assert_eq!(
        interpret_answer("free words", &options, true),
        AnswerVerdict::Option("free words".to_owned())
    );
    let mut deadline = AskDeadline::new(1000);
    assert_eq!(deadline.remaining(500), 1000.0);
    assert!(!deadline.expired(1499));
    assert!(deadline.expired(1500));
    let mut no_limit = AskDeadline::new(0);
    assert!(no_limit.remaining(0).is_infinite());
    assert!(!no_limit.expired(0));

    let dir = tempdir().unwrap();
    let gate =
        GateContext::new(dir.path(), Policy::new(PolicyOptions::default())).with_ungated(true);
    let asker = FnAsker(|_question: AskQuestion| -> BoxFuture<'static, AskOutcome> {
        Box::pin(async {
            AskOutcome::Answered {
                answer: "Blue".to_owned(),
            }
        })
    });
    let ask_ref = AskRef::new(Arc::new(asker));
    let clarify = ClarifyTool::new(gate.clone()).with_ask_ref(ask_ref.clone());
    let output = clarify
        .run(json!({"questions": [{"question": " Pick ", "options": ["Red", "Blue"]}]}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["status"], json!("answered"));
    assert_eq!(value["answer"], json!("Blue"));
    assert_eq!(value["question"], json!("Pick"));
    assert!(ask_ref.used());
    let no_person = ClarifyTool::new(gate.clone())
        .run(json!({"questions": [{"question": "Alone?"}]}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&no_person.content).unwrap();
    assert_eq!(value["status"], json!("no-person"));
    assert_eq!(value["note"], json!(NO_PERSON_NOTE));
    let invalid = clarify
        .run(json!({"questions": [{"question": "Q", "extra": 1}]}))
        .await
        .unwrap_err();
    assert!(matches!(invalid, ToolError::Failed(_)));

    struct FakeDesigner;
    impl WidgetDesigner for FakeDesigner {
        fn widget<'a>(
            &'a self,
            _title: &'a str,
            _brief: &'a str,
        ) -> BoxFuture<'a, Result<Option<String>, String>> {
            Box::pin(async { Ok(Some("<div>ok</div>".to_owned())) })
        }
    }
    struct CaptureView(Arc<Mutex<Vec<ViewPayload>>>);
    impl Viewer for CaptureView {
        fn show<'a>(&'a self, view: &'a ViewPayload) -> BoxFuture<'a, Result<(), String>> {
            self.0.lock().unwrap().push(view.clone());
            Box::pin(async { Ok(()) })
        }
    }
    let views = Arc::new(Mutex::new(Vec::new()));
    let widget = WidgetTool::new(gate)
        .with_designer(Arc::new(FakeDesigner))
        .with_view_ref(ViewRef::new(Arc::new(CaptureView(views.clone()))));
    let output = widget
        .run(json!({"title": "Chart", "brief": "Draw it"}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["ok"], json!(true));
    assert_eq!(value["title"], json!("Chart"));
    assert_eq!(
        views.lock().unwrap()[0].code,
        "<!--own-card--><div>ok</div>"
    );
}

struct FakeClassifier;

impl Classifier for FakeClassifier {
    fn classify<'a>(
        &'a self,
        request: &'a DecisionRequest,
    ) -> BoxFuture<'a, Result<DecisionAnswer, String>> {
        Box::pin(async move {
            let mut answers = Map::new();
            answers.insert("positive".to_owned(), json!(request.state.contains("good")));
            Ok(DecisionAnswer {
                model: "fake-decision".to_owned(),
                answers,
            })
        })
    }
}

#[tokio::test]
async fn classify_uses_the_injected_decision_model_and_gates() {
    let dir = tempdir().unwrap();
    let gate =
        GateContext::new(dir.path(), Policy::new(PolicyOptions::default())).with_ungated(true);
    let tool = ClassifyTool::new(gate, Arc::new(FakeClassifier));
    let output = tool
        .run(json!({
            "state": "good product",
            "questions": {"positive": {"type": "binary"}}
        }))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["model"], json!("fake-decision"));
    assert_eq!(value["answers"]["positive"], json!(true));
    let invalid = tool
        .run(json!({"state": "x", "questions": "not-an-object"}))
        .await
        .unwrap_err();
    assert!(invalid.to_string().contains("questions must be an object"));
}

#[tokio::test]
async fn sessions_and_search_history_use_the_real_store() {
    let dir = tempdir().unwrap();
    let store = Arc::new(SessionStore::open(open_db(dir.path()).unwrap()));
    store.ensure_sessions().unwrap();
    let changed = Arc::new(AtomicUsize::new(0));
    let changed_clone = changed.clone();
    let sessions =
        SessionsTool::with_store(store.clone(), dir.path()).with_on_changed(Arc::new(move || {
            changed_clone.fetch_add(1, Ordering::SeqCst);
        }));
    let listed = sessions.run(json!({})).await.unwrap();
    let listed: Value = serde_json::from_str(&listed.content).unwrap();
    assert_eq!(listed["sessions"][0]["name"], json!("Kou"));
    assert_eq!(listed["sessions"][0]["default"], json!(true));
    let created = sessions
        .run(json!({"action": "create", "name": "Finanzas"}))
        .await
        .unwrap();
    let created: Value = serde_json::from_str(&created.content).unwrap();
    assert_eq!(created["ok"], json!(true));
    let finance_id = created["session"]["id"].as_str().unwrap().to_owned();
    assert_eq!(changed.load(Ordering::SeqCst), 1);
    let duplicate = sessions
        .run(json!({"action": "create", "name": "finanzas"}))
        .await
        .unwrap();
    let duplicate: Value = serde_json::from_str(&duplicate.content).unwrap();
    assert_eq!(duplicate["ok"], json!(false));
    assert!(
        duplicate["error"]
            .as_str()
            .unwrap()
            .contains("already exists")
    );
    assert_eq!(changed.load(Ordering::SeqCst), 1);
    let renamed = sessions
        .run(json!({"action": "rename", "id": finance_id, "name": "Viajes"}))
        .await
        .unwrap();
    let renamed: Value = serde_json::from_str(&renamed.content).unwrap();
    assert_eq!(renamed["ok"], json!(true));
    assert_eq!(renamed["session"]["id"], json!(finance_id));
    assert_eq!(changed.load(Ordering::SeqCst), 2);
    let routine_refused = with_run_scope(
        RunScope {
            routine_name: Some("nightly".to_owned()),
            ..RunScope::default()
        },
        async {
            let output = sessions
                .run(json!({"action": "create", "name": "No"}))
                .await
                .unwrap();
            serde_json::from_str::<Value>(&output.content).unwrap()
        },
    )
    .await;
    assert_eq!(routine_refused["ok"], json!(false));
    assert!(
        routine_refused["error"]
            .as_str()
            .unwrap()
            .contains("routine")
    );

    let default_id = store.default_session_id().unwrap();
    let finance = store.session(&finance_id).unwrap().unwrap();
    store
        .append_messages(
            &finance_id,
            &[TranscriptMessage::new(
                TranscriptRole::User,
                "reserve flight",
            )],
        )
        .unwrap();
    store
        .append_messages(
            &default_id,
            &[TranscriptMessage::new(TranscriptRole::User, "rent paid")],
        )
        .unwrap();
    let history = SearchHistoryTool::with_store(dir.path(), store.clone());
    let output = history.run(json!({"view": "chat"})).await.unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["messages"].as_array().unwrap().len(), 1);
    assert!(
        value["messages"][0]["text"]
            .as_str()
            .unwrap()
            .contains("rent paid")
    );

    let output = with_run_scope(
        RunScope {
            session_id: Some("routine-1".to_owned()),
            chat_session_id: Some(finance.id.clone()),
            ..RunScope::default()
        },
        async {
            let output = history
                .run(json!({"view": "chat", "keyword": "flight"}))
                .await
                .unwrap();
            serde_json::from_str::<Value>(&output.content).unwrap()
        },
    )
    .await;
    assert_eq!(output["messages"].as_array().unwrap().len(), 1);
    assert!(
        output["messages"][0]["text"]
            .as_str()
            .unwrap()
            .contains("reserve flight")
    );

    let output = history
        .run(json!({"view": "transcript", "session": finance_id, "keyword": "reserve"}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["matches"][0]["session"], json!(finance_id));
    let all = history.run(json!({"session": "all"})).await.unwrap();
    let all: Value = serde_json::from_str(&all.content).unwrap();
    let mut names: Vec<&str> = all["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["sessionName"].as_str().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, vec!["Kou", "Viajes"]);
    let everywhere = history
        .run(json!({"view": "transcript", "session": "all", "keyword": "reserve"}))
        .await
        .unwrap();
    let everywhere: Value = serde_json::from_str(&everywhere.content).unwrap();
    assert_eq!(everywhere["matches"][0]["sessionName"], json!("Viajes"));
    let missing = history
        .run(json!({"session": "missing"}))
        .await
        .unwrap_err();
    assert!(missing.to_string().contains("Session not found: missing"));
    let filters = history
        .run(json!({"view": "transcript", "keyword": "x", "from": "2026-01-01T00:00:00Z"}))
        .await
        .unwrap_err();
    assert!(filters.to_string().contains("date filters"));
}

fn png_bytes() -> Vec<u8> {
    let image = image::RgbaImage::from_pixel(2, 3, image::Rgba([255, 0, 0, 255]));
    let mut bytes = Vec::new();
    image
        .write_to(
            &mut std::io::Cursor::new(&mut bytes),
            image::ImageFormat::Png,
        )
        .unwrap();
    bytes
}

#[test]
fn image_info_images_and_media_flow() {
    let dir = tempdir().unwrap();
    let png = png_bytes();
    let info = sniff_image(&png);
    assert_eq!(info.mime, "image/png");
    assert!(!info.animated);
    assert!(unsupported_for_vision(&info).is_none());
    let probe = probe_image(&png);
    assert_eq!((probe.width, probe.height), (Some(2), Some(3)));
    assert_eq!(probe.bytes, png.len());
    let mut webp = b"RIFF\0\0\0\0WEBP".to_vec();
    webp.extend_from_slice(b"ANIM\0\0\0\0");
    let animated = sniff_image(&webp);
    assert!(animated.animated);
    assert!(
        unsupported_for_vision(&animated)
            .unwrap()
            .contains("animated")
    );
    let svg = sniff_image(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
    assert_eq!(svg.mime, "image/svg+xml");
    assert!(unsupported_for_vision(&svg).unwrap().contains("SVG"));

    assert_eq!(sniff_image(&[1u8, 2, 3]).mime, "");
    let raw = vec![7u8; 800];
    use base64::Engine as _;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&raw);
    let data_url = format!("data:image/png;base64,{encoded}");
    assert!(data_url.len() > 1024);
    let spilled = materialize_images(dir.path(), json!({"note": "short", "image": data_url}));
    assert_eq!(spilled["note"], json!("short"));
    assert_eq!(spilled["image"]["bytes"], json!(800));
    let saved = spilled["image"]["savedTo"].as_str().unwrap();
    assert_eq!(fs::read(saved).unwrap(), raw);
    assert!(saved.ends_with(".png"));

    assert_eq!(media_kind("image/png"), kou::tools::media::MediaKind::Image);
    assert_eq!(media_kind("audio/wav"), kou::tools::media::MediaKind::Audio);
    assert_eq!(
        media_kind("application/pdf"),
        kou::tools::media::MediaKind::Document
    );
    assert!(is_audio_input_supported("audio/wav"));
    assert!(!is_audio_input_supported("audio/ogg"));
    assert!(is_document_input_supported("application/pdf"));
    assert!(!is_document_input_supported("application/msword"));
    let caps = ModelCapabilities {
        vision: Some(true),
        audio: Some(false),
        video: Some(false),
        documents: Some(true),
    };
    assert!(supports_modality(
        None,
        kou::llm::model_media::MediaModality::Image
    ));
    assert!(supports_modality(
        Some(&caps),
        kou::llm::model_media::MediaModality::Image
    ));
    assert!(!supports_modality(
        Some(&caps),
        kou::llm::model_media::MediaModality::Audio
    ));

    let pic = dir.path().join("pic.png");
    fs::write(&pic, &png).unwrap();
    let pic_str = pic.to_string_lossy().into_owned();
    let output = with_media(
        json!({"path": "pic.png", "bytes": png.len()}),
        &[MediaRef {
            path: pic_str.clone(),
            mime: "image/png".to_owned(),
        }],
    );
    assert_eq!(media_refs(&output).unwrap().len(), 1);
    let model_output = media_model_output(&output);
    assert_eq!(model_output["type"], json!("content"));
    assert_eq!(model_output["value"][1]["type"], json!("file"));
    assert_eq!(model_output["value"][1]["mediaType"], json!("image/png"));
    assert_eq!(model_output["value"][1]["filename"], json!(pic_str));
    let missing = media_model_output(&with_media(
        json!({"path": "gone.png"}),
        &[MediaRef {
            path: dir.path().join("gone.png").to_string_lossy().into_owned(),
            mime: "image/png".to_owned(),
        }],
    ));
    assert!(
        missing["value"][1]["text"]
            .as_str()
            .unwrap()
            .contains("no longer available")
    );
    assert_eq!(
        media_model_output(&json!("plain")),
        json!({"type": "text", "value": "plain"})
    );
    assert_eq!(
        media_model_output(&json!({"ok": true})),
        json!({"type": "json", "value": {"ok": true}})
    );

    fs::write(dir.path().join("note.wav"), b"RIFF\0\0\0\0WAVEfmt ").unwrap();
    fs::write(dir.path().join("voice.ogg"), b"OggS....").unwrap();
    fs::write(dir.path().join("doc.pdf"), b"%PDF-1.7\n").unwrap();
    let text = format!(
        "[file {pic_str} (image/png)] [file note.wav (audio/wav)] [file voice.ogg (audio/ogg)] [file doc.pdf (application/pdf)] [file gone.png (image/png)] see"
    );
    let all_caps = ModelCapabilities {
        vision: Some(true),
        audio: Some(true),
        video: Some(true),
        documents: Some(true),
    };
    let parts = user_media_parts(
        dir.path(),
        &text,
        Some(&all_caps),
        Some(&[dir.path().to_path_buf()]),
    );
    let file_types: Vec<&str> = parts
        .iter()
        .filter(|part| part["type"] == "file")
        .map(|part| part["mediaType"].as_str().unwrap())
        .collect();
    assert_eq!(
        file_types,
        vec!["image/png", "audio/wav", "application/pdf"]
    );
    let notes: String = parts
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(notes.contains("voice.ogg") && notes.contains("audio input format is not supported"));
    assert!(notes.contains("gone.png") && notes.contains("not available"));

    let image_only = ModelCapabilities {
        vision: Some(true),
        audio: Some(false),
        video: Some(false),
        documents: Some(false),
    };
    let parts = user_media_parts(dir.path(), &text, Some(&image_only), None);
    assert_eq!(
        parts.iter().filter(|part| part["type"] == "file").count(),
        1
    );
    let outside = tempdir().unwrap();
    let outside_pic = outside.path().join("secret.png");
    fs::write(&outside_pic, &png).unwrap();
    let outside_text = format!("[file {} (image/png)] see", outside_pic.to_string_lossy());
    let parts = user_media_parts(
        dir.path(),
        &outside_text,
        Some(&all_caps),
        Some(&[dir.path().to_path_buf()]),
    );
    assert!(
        parts[0]["text"]
            .as_str()
            .unwrap()
            .contains("outside the readable roots")
    );
}

#[tokio::test]
async fn todo_followup_reviews_due_items_and_tracks_state() {
    let dir = tempdir().unwrap();
    let store = SessionStore::open(open_db(dir.path()).unwrap());
    store.ensure_sessions().unwrap();
    let base_update = "2026-06-01T10:00:00.000Z";
    let todo = kou::tools::todo::TodoStore {
        next_id: 2,
        items: vec![kou::tools::todo::TodoItem {
            id: "t-1".to_owned(),
            title: "Follow up".to_owned(),
            content: None,
            context: None,
            due: None,
            next_check_at: None,
            session_id: Some(LEGACY_SESSION_ID.to_owned()),
            record: None,
            created_at: base_update.to_owned(),
            updated_at: base_update.to_owned(),
        }],
    };
    save_todo_items(dir.path(), &todo).unwrap();
    let due_at = parse_iso_timestamp(Some("2026-06-01T10:31:00.000Z")).unwrap();
    let due = select_due_items(dir.path(), LEGACY_SESSION_ID, None, due_at).unwrap();
    assert_eq!(due.len(), 1);
    assert!(
        select_due_items(dir.path(), LEGACY_SESSION_ID, None, due_at - 120_000)
            .unwrap()
            .is_empty()
    );

    assert!(todo_followup_notice(&["t-1".to_owned()]).contains("t-1"));
    assert_eq!(todo_followup_retry_delay(1), 30_000);
    assert_eq!(todo_followup_retry_delay(2), 60_000);
    assert_eq!(todo_followup_retry_delay(20), 30 * 60_000);
    assert!(parse_state("not json").items.is_empty());
    let parsed = parse_state(
        r#"{"items":{"t-1":{"attempts":2,"lastSuccessAt":"  ","nextAttemptAt":"2026-06-01T11:00:00Z"}}}"#,
    );
    assert_eq!(parsed.items["t-1"].attempts, Some(2));
    assert!(parsed.items["t-1"].last_success_at.is_none());
    save_todo_followup_state(dir.path(), &parsed).unwrap();
    assert_eq!(load_todo_followup_state(dir.path()), parsed);

    let clock = Arc::new(Mutex::new(due_at));
    let scheduled = Arc::new(Mutex::new(Vec::<FollowupMessage>::new()));
    let scheduled_clone = scheduled.clone();
    let clock_clone = clock.clone();
    let scheduler = Arc::new(
        TodoFollowupScheduler::new(
            dir.path(),
            Arc::new(
                move |message: FollowupMessage| -> BoxFuture<'static, Result<(), String>> {
                    scheduled_clone.lock().unwrap().push(message);
                    Box::pin(async { Ok(()) })
                },
            ),
        )
        .with_now(Arc::new(move || *clock_clone.lock().unwrap())),
    );
    // The state left by parse_state has a future retry, so clear it first.
    save_todo_followup_state(dir.path(), &Default::default()).unwrap();
    scheduler.tick().await.unwrap();
    assert_eq!(scheduled.lock().unwrap().len(), 1);
    assert!(scheduled.lock().unwrap()[0].text.contains("t-1"));
    let state = load_todo_followup_state(dir.path());
    assert!(state.items["t-1"].last_success_at.is_some());
    assert_eq!(
        state.items["t-1"].last_success_updated_at.as_deref(),
        Some(base_update)
    );
    scheduler.tick().await.unwrap();
    assert_eq!(scheduled.lock().unwrap().len(), 1, "daily cadence");

    // Failure records attempts and retry time; retry waits until it passes.
    let failing = Arc::new(
        TodoFollowupScheduler::new(
            dir.path(),
            Arc::new(
                |_message: FollowupMessage| -> BoxFuture<'static, Result<(), String>> {
                    Box::pin(async { Err("boom".to_owned()) })
                },
            ),
        )
        .with_now(Arc::new({
            let clock = clock.clone();
            move || *clock.lock().unwrap()
        })),
    );
    let later = due_at + 25 * 60 * 60 * 1000;
    *clock.lock().unwrap() = later;
    failing.tick().await.unwrap();
    let state = load_todo_followup_state(dir.path());
    assert_eq!(state.items["t-1"].attempts, Some(1));
    let retry = parse_iso_timestamp(state.items["t-1"].next_attempt_at.as_deref()).unwrap();
    assert_eq!(retry, later + 30_000);
    *clock.lock().unwrap() = later + 10_000;
    assert!(
        select_due_items(dir.path(), LEGACY_SESSION_ID, None, later + 10_000)
            .unwrap()
            .is_empty()
    );
    scheduler.stop();
}

struct FakeSender {
    sent: Arc<Mutex<Vec<String>>>,
    fail: bool,
}

impl ChannelSender for FakeSender {
    fn send_bubbles<'a>(
        &'a self,
        bubbles: &'a [DeliveryBubble],
        _reply_to: Option<u64>,
    ) -> BoxFuture<'a, Option<ChannelDelivery>> {
        self.sent.lock().unwrap().push(
            bubbles
                .iter()
                .map(|b| b.text.clone())
                .collect::<Vec<_>>()
                .join("|"),
        );
        let fail = self.fail;
        Box::pin(async move {
            Some(if fail {
                ChannelDelivery::Failed
            } else {
                ChannelDelivery::Delivered
            })
        })
    }
}

struct LegacySender(Arc<Mutex<Vec<String>>>);

impl ChannelSender for LegacySender {
    fn send_text<'a>(
        &'a self,
        text: &'a str,
        _buttons: Option<&'a [kou::tools::send_message::DeliveryButton]>,
        _reply_to: Option<u64>,
    ) -> BoxFuture<'a, Option<ChannelDelivery>> {
        self.0.lock().unwrap().push(text.to_owned());
        Box::pin(async { Some(ChannelDelivery::Delivered) })
    }
}

struct FakeReactor(Result<(), String>);

impl Reactor for FakeReactor {
    fn react<'a>(&'a self, _message_id: u64, _emoji: &'a str) -> BoxFuture<'a, Result<(), String>> {
        let result = self.0.clone();
        Box::pin(async move { result })
    }
}

struct FakeCall(Arc<Mutex<Vec<String>>>);

impl StartCall for FakeCall {
    fn start<'a>(
        &'a self,
        reason: &'a str,
        _context: Option<&'a str>,
        initiator: &'a str,
        _chat_session_id: Option<&'a str>,
        _owner: Option<Arc<kou::gateway::call::channel::VoiceChannel>>,
    ) -> BoxFuture<'a, Result<CallOutcome, String>> {
        self.0.lock().unwrap().push(format!("{initiator}:{reason}"));
        Box::pin(async {
            Ok(CallOutcome {
                id: Some("call-1".to_owned()),
                answered: true,
                reason: None,
                channel: None,
                instruction: None,
            })
        })
    }
}

#[tokio::test]
async fn send_message_runtime_delivers_stages_reacts_and_strips_silence() {
    let dir = tempdir().unwrap();
    let store = SessionStore::open(open_db(dir.path()).unwrap());
    store.ensure_sessions().unwrap();
    let default_id = store.default_session_id().unwrap();
    let gate =
        GateContext::new(dir.path(), Policy::new(PolicyOptions::default())).with_ungated(true);

    let sent = Arc::new(Mutex::new(Vec::new()));
    let send_ref = SendRef::new(Arc::new(FakeSender {
        sent: sent.clone(),
        fail: false,
    }));
    let tool = SendMessageTool::new(gate.clone(), send_ref.clone());
    let output = tool
        .run(json!({"kind": "message", "bubbles": [{"text": "hello"}, {"text": "again"}]}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["delivered"], json!(true));
    assert_eq!(sent.lock().unwrap().as_slice(), ["hello|again"]);
    assert!(send_ref.used());
    let second = tool
        .run(json!({"kind": "message", "text": "duplicate"}))
        .await
        .unwrap();
    let second: Value = serde_json::from_str(&second.content).unwrap();
    assert!(second["reason"].as_str().unwrap().contains("once per turn"));

    let report = dir.path().join("report.txt");
    fs::write(&report, "report").unwrap();
    let report_path = report.to_string_lossy().into_owned();
    let legacy_sent = Arc::new(Mutex::new(Vec::new()));
    let legacy_tool = SendMessageTool::new(
        gate.clone(),
        SendRef::new(Arc::new(LegacySender(legacy_sent.clone()))),
    );
    let legacy = legacy_tool
        .run(json!({"kind": "message", "text": format!("Legacy\nMEDIA:{report_path}")}))
        .await
        .unwrap();
    let legacy: Value = serde_json::from_str(&legacy.content).unwrap();
    assert_eq!(legacy["delivered"], json!(true));
    assert_eq!(
        legacy_sent.lock().unwrap()[0],
        format!("Legacy\nMEDIA:{report_path}")
    );

    let silent_ref = SendRef::default();
    let silent_tool = SendMessageTool::new(gate.clone(), silent_ref.clone());
    let silent = silent_tool
        .run(json!({"kind": "message", "bubbles": [{"text": "[SILENT]"}]}))
        .await
        .unwrap();
    let silent: Value = serde_json::from_str(&silent.content).unwrap();
    assert_eq!(silent["silent"], json!(true));
    assert!(silent_ref.silent());
    assert!(!silent_ref.used());

    let react_ref = SendRef::default();
    let react_tool = SendMessageTool::new(gate.clone(), react_ref)
        .with_react(ReactRef::new(Arc::new(FakeReactor(Ok(())))));
    let output = react_tool
        .run(json!({"kind": "react", "replyTo": 4, "emoji": "👍"}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["delivered"], json!(true));
    let no_react = SendMessageTool::new(gate.clone(), SendRef::default());
    let output = no_react
        .run(json!({"kind": "react", "replyTo": 4, "emoji": "👍"}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert!(value["reason"].as_str().unwrap().contains("reactions"));
    let failing = SendMessageTool::new(gate.clone(), SendRef::default())
        .with_react(ReactRef::new(Arc::new(FakeReactor(Err("nope".to_owned())))));
    let output = failing
        .run(json!({"kind": "react", "replyTo": 4, "emoji": "👍"}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert!(
        value["reason"]
            .as_str()
            .unwrap()
            .contains("rejected the reaction")
    );

    let staged_ref = SendRef::default();
    let worker = SendMessageTool::routine(gate.clone(), staged_ref.clone());
    let staged = worker
        .run(json!({"text": "done", "context": "private"}))
        .await
        .unwrap();
    let staged: Value = serde_json::from_str(&staged.content).unwrap();
    assert_eq!(staged["staged"], json!(true));
    assert_eq!(staged["delivered"], json!(false));
    assert_eq!(staged_ref.staged_text().as_deref(), Some("done"));
    assert_eq!(staged_ref.context().as_deref(), Some("private"));
    assert!(staged_ref.used());
    let bad_worker = SendMessageTool::routine(gate.clone(), SendRef::default());
    let rejected = bad_worker
        .run(json!({"bubbles": [{"text": "a"}, {"text": "b"}]}))
        .await
        .unwrap();
    let rejected: Value = serde_json::from_str(&rejected.content).unwrap();
    assert!(
        rejected["reason"]
            .as_str()
            .unwrap()
            .contains("A routine finishes")
    );

    // Automated context is recorded as private user context in the chat session.
    let context_ref = SendRef::new(Arc::new(FakeSender {
        sent: Arc::new(Mutex::new(Vec::new())),
        fail: false,
    }));
    let delivered = with_run_scope(
        RunScope {
            send_ref: Some(context_ref.clone()),
            routine_name: Some("nightly".to_owned()),
            chat_session_id: Some(default_id.clone()),
            ..RunScope::default()
        },
        async {
            handle_send_message(
                &gate,
                &context_ref,
                None,
                &json!({"kind": "message", "text": "report", "context": "evidence"}),
                false,
            )
            .await
            .unwrap()
        },
    )
    .await;
    assert!(delivered.delivered);
    let transcript = store.load_transcript(&default_id).unwrap();
    assert!(transcript.iter().any(|row| {
        row.name.as_deref() == Some("context") && row.content == "[context] evidence"
    }));

    let messages = vec![
        TranscriptMessage {
            role: TranscriptRole::Assistant,
            content: "[SILENT]".to_owned(),
            name: None,
            at: None,
            raw: Some(r#"{"role":"assistant","content":[{"type":"text","text":"[SILENT]"}]}"#.to_owned()),
        },
        TranscriptMessage {
            role: TranscriptRole::Assistant,
            content: String::new(),
            name: None,
            at: None,
            raw: Some(r#"{"role":"assistant","content":[{"type":"tool-call","toolCallId":"c1","toolName":"send_message"}]}"#.to_owned()),
        },
        TranscriptMessage {
            role: TranscriptRole::Tool,
            content: String::new(),
            name: None,
            at: None,
            raw: Some(r#"{"role":"tool","content":[{"type":"tool-result","toolCallId":"c1","toolName":"send_message","output":{"value":{"silent":true}}}]}"#.to_owned()),
        },
        TranscriptMessage::new(TranscriptRole::Assistant, "kept"),
    ];
    let stripped = strip_silent_messages(&messages);
    assert_eq!(stripped.len(), 1);
    assert_eq!(stripped[0].content, "kept");
}

#[tokio::test]
async fn call_tool_uses_injected_starter_and_policy() {
    let dir = tempdir().unwrap();
    let gate =
        GateContext::new(dir.path(), Policy::new(PolicyOptions::default())).with_ungated(true);
    let calls = Arc::new(Mutex::new(Vec::new()));
    let tool = CallTool::new(gate, Arc::new(FakeCall(calls.clone())));
    let output = tool
        .run(json!({"reason": "urgent", "context": "details"}))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(value["answered"], json!(true));
    assert_eq!(value["id"], json!("call-1"));
    assert_eq!(calls.lock().unwrap().as_slice(), ["agent:urgent"]);
    let invalid = tool.run(json!({"reason": "   "})).await.unwrap();
    let value: Value = serde_json::from_str(&invalid.content).unwrap();
    assert_eq!(value["reason"], json!("A call needs a reason."));
}
