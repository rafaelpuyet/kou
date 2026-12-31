//! Session extras: token estimates, compaction, conversation reading, search, forks and checkpoints.
use std::path::Path;
use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use kou::gateway::EventStore;
use kou::session::{
    ChatSearchInput, EstimableMessage, SUMMARY_SECTIONS, SessionStore, Summarizer,
    TranscriptMessage, TranscriptRole, TurnCheckpoint, TurnCheckpointController,
    TurnCheckpointStore, TurnDeliveryFlags, TurnOwner, WindowOptions, active_turn_ids,
    build_compaction_instruction, build_structured_summary, clamp_fork_timeout, compaction_limit,
    create_turn_checkpoint_store, estimate_messages_tokens, estimate_model_tokens, estimate_tokens,
    estimate_tools_tokens, fork_chain, fork_session, is_truncated_summary,
    load_subagent_checkpoint, normalize_window, preflight_compaction, read_conversation,
    read_user_attachment, read_user_attachments, resolve_context_window, search_chat,
    search_transcript, session_parent, tail_start_by_tokens, token_tail_budget,
};
use kou::storage::open_db;
use kou::subagents::{
    PendingSubagentResult, list_pending_subagent_results, record_pending_subagent_result,
    remove_pending_subagent_result,
};
use kou_protocol::PushEvent;
use serde_json::{Value, json};
use tempfile::TempDir;

fn store_at(dir: &Path) -> SessionStore {
    let store = SessionStore::open(open_db(dir).unwrap());
    store.ensure_sessions().unwrap();
    assert!(dir.join(".sqlite-migration-ok").is_file());
    store
}

fn fresh() -> (TempDir, SessionStore) {
    let dir = TempDir::new().unwrap();
    let store = store_at(dir.path());
    (dir, store)
}

fn user(content: &str) -> TranscriptMessage {
    TranscriptMessage::new(TranscriptRole::User, content)
}

fn assistant(content: &str, raw: Option<String>) -> TranscriptMessage {
    TranscriptMessage {
        raw,
        ..TranscriptMessage::new(TranscriptRole::Assistant, content)
    }
}

fn tool_row(content: &str, raw: Option<String>) -> TranscriptMessage {
    TranscriptMessage {
        raw,
        ..TranscriptMessage::new(TranscriptRole::Tool, content)
    }
}

fn role_raw(role: &str, content: Value) -> String {
    json!({"role": role, "content": content}).to_string()
}

#[test]
fn token_estimates_and_context_window_match_the_baseline_rules() {
    assert_eq!(estimate_tokens(""), 0);
    assert_eq!((estimate_tokens("abcd"), estimate_tokens("abcde")), (1, 2));
    let messages = vec![
        EstimableMessage {
            role: Some("user".into()),
            content: Some("abcd".into()),
            raw: None,
        },
        EstimableMessage {
            role: Some("assistant".into()),
            content: Some("ignored".into()),
            raw: Some("12345678".into()),
        },
    ];
    assert_eq!(estimate_messages_tokens(&messages), 13);
    let model =
        vec![json!({"role": "user", "content": [{"type": "file", "data": "a".repeat(20_001)}]})];
    let marker = json!({"role": "user", "content": [{"type": "file", "data": "[media]"}]});
    assert_eq!(
        estimate_model_tokens(&model),
        estimate_tokens(&marker.to_string())
    );
    let tools = json!({"one": {"description": "abcd", "parameters": {"type": "object"}}});
    let schema = estimate_tokens(&json!({"type": "object"}).to_string());
    assert_eq!(estimate_tools_tokens(Some(&tools)), 80 + 1 + schema);
    assert_eq!(estimate_tools_tokens(None), 0);
    let limits: Vec<u64> = [50_000, 200_000, 250_000, 260_000, 300_000, 1_000_000]
        .into_iter()
        .map(compaction_limit)
        .collect();
    assert_eq!(
        limits,
        vec![40_000, 160_000, 200_000, 208_000, 260_000, 260_000]
    );
    assert_eq!(normalize_window(Some(&json!("50000"))), Some(50_000));
    assert_eq!(normalize_window(Some(&json!(0))), None);
    assert_eq!(normalize_window(Some(&json!("abc"))), None);
    assert_eq!(
        resolve_context_window(&WindowOptions::new().context_window(json!(50_000))),
        50_000
    );
    let dir = TempDir::new().unwrap();
    std::fs::write(
        dir.path().join("providers.json"),
        r#"{"Acme":{"contextWindow":"12345"}}"#,
    )
    .unwrap();
    assert_eq!(
        resolve_context_window(&WindowOptions::new().model("acme/model").cwd(dir.path())),
        12_345
    );
    assert_eq!(
        resolve_context_window(&WindowOptions::new().model("missing/model").cwd(dir.path())),
        200_000
    );
    let free = token_tail_budget(Some(32_000), 0);
    assert_eq!(token_tail_budget(Some(32_000), 1_000), free);
    assert!(token_tail_budget(Some(32_000), 24_000) < free);
}

struct FakeSummarizer {
    seen: Arc<Mutex<Vec<(usize, String)>>>,
    reply: Result<String, String>,
}

impl Summarizer for FakeSummarizer {
    fn summarize(
        &self,
        window: Vec<TranscriptMessage>,
        previous: String,
        _context: kou::session::SummaryContext,
    ) -> BoxFuture<'static, Result<String, String>> {
        let seen = Arc::clone(&self.seen);
        let reply = self.reply.clone();
        Box::pin(async move {
            seen.lock().unwrap().push((window.len(), previous));
            reply
        })
    }
}

fn seed_filler(store: &SessionStore, agent: &str, count: usize) {
    for index in 0..count {
        store
            .append_messages(agent, &[user(&format!("turn {index} with enough filler"))])
            .unwrap();
    }
}

#[tokio::test]
async fn compaction_summarizes_the_middle_and_keeps_failed_spans_pending() {
    let (_dir, store) = fresh();
    seed_filler(&store, "auto", 6);
    let outcome = preflight_compaction(
        &store,
        kou::session::PreflightDeps::new("auto", "S").with_window(1),
    )
    .await;
    assert!(outcome.compacted);
    assert_eq!(
        (outcome.cursor, store.meta("auto").unwrap().cursor),
        (Some(4), 4)
    );
    let body = store.summary_body("auto").unwrap();
    for section in SUMMARY_SECTIONS {
        assert!(body.contains(section), "{section}");
    }
    assert!(body.contains("Local compaction") && body.contains("turn 0 with enough filler"));
    assert_eq!(store.load_transcript_from("auto", 4).unwrap().len(), 2);

    let (_dir, store) = fresh();
    seed_filler(&store, "auto", 6);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let summarizer = FakeSummarizer {
        seen: Arc::clone(&seen),
        reply: Ok("# Goal\nFake summary".into()),
    };
    let mut deps = kou::session::PreflightDeps::new("auto", "S");
    deps.window_size = Some(1);
    deps.summarize = Some(&summarizer);
    assert_eq!(preflight_compaction(&store, deps).await.cursor, Some(4));
    assert_eq!(seen.lock().unwrap().as_slice(), &[(4, String::new())]);
    assert_eq!(
        store.summary_body("auto").unwrap(),
        "# Goal\nFake summary\n"
    );
    assert!(is_truncated_summary("length") && !is_truncated_summary("stop"));

    let (_failed_dir, failed_store) = fresh();
    seed_filler(&failed_store, "auto", 6);
    let failed = FakeSummarizer {
        seen: Arc::new(Mutex::new(Vec::new())),
        reply: Err("model down".into()),
    };
    let mut deps = kou::session::PreflightDeps::new("auto", "S");
    deps.window_size = Some(1);
    deps.summarize = Some(&failed);
    assert!(!preflight_compaction(&failed_store, deps).await.compacted);
    assert_eq!(
        (
            failed_store.meta("auto").unwrap().cursor,
            failed_store.summary_body("auto").unwrap()
        ),
        (0, String::new())
    );
    assert!(build_compaction_instruction("").contains(SUMMARY_SECTIONS[0]));
    assert!(build_structured_summary(&[user("goal")]).contains("# Goal\ngoal"));
    assert_eq!(tail_start_by_tokens(&[user("a"), user("b")], 1_000), 0);
}

#[tokio::test]
async fn compaction_respects_the_window_threshold() {
    let (_dir, store) = fresh();
    for index in 0..12 {
        store
            .append_messages(
                "kou",
                &[user(&format!("{index} turn with enough filler to matter "))],
            )
            .unwrap();
    }
    let probe = preflight_compaction(
        &store,
        kou::session::PreflightDeps::new("kou", "system prompt").with_window(10_000_000),
    )
    .await;
    let tokens = probe.tokens_used as f64;
    let low = preflight_compaction(
        &store,
        kou::session::PreflightDeps::new("kou", "system prompt")
            .with_window((tokens / 0.6).ceil() as u64),
    )
    .await;
    assert!(!low.compacted);
    let high = preflight_compaction(
        &store,
        kou::session::PreflightDeps::new("kou", "system prompt")
            .with_window((tokens / 0.9).ceil() as u64),
    )
    .await;
    assert!(high.compacted);
}

#[test]
fn conversation_shows_users_attachments_bubbles_and_tool_progress() {
    let (dir, store) = fresh();
    let at = "2026-11-17T12:00:00.000Z";
    let row = |message: TranscriptMessage| TranscriptMessage {
        at: Some(at.to_owned()),
        ..message
    };
    store
        .append_messages(
            "kou",
            &[
                row(user("Hello")),
                row(user(
                    "[Tue Nov 17, 12:00] [audio inbox/voice note.OGG (transcribed)]: hola",
                )),
                row(user("[audio inbox/silent.m4a (untranscribed)] escucha")),
                row(user(
                    "[routine:weather @ 2026] Delivered to user: Rain today.",
                )),
                row(user(
                    "[routine:weather @ 2026] Queued for delivery: Rain today.",
                )),
            ],
        )
        .unwrap();
    let entries = serde_json::to_value(read_conversation(dir.path(), "kou", 10).unwrap()).unwrap();
    assert_eq!(
        entries,
        json!([
            {"kind": "user", "text": "Hello", "at": at},
            {"kind": "user", "text": "hola", "at": at, "attachment":
                {"path": "inbox/voice note.OGG", "mime": "audio/ogg", "name": "voice note.OGG"}},
            {"kind": "user", "text": "escucha", "at": at, "attachment":
                {"path": "inbox/silent.m4a", "mime": "audio/mp4", "name": "silent.m4a"}},
            {"kind": "message", "text": "Rain today.", "at": at, "routine": "weather"},
            {"kind": "message", "text": "Rain today.", "at": at, "routine": "weather"}
        ])
    );
    assert!(read_conversation(dir.path(), "kou", 0).unwrap().is_empty());
    assert_eq!(read_conversation(dir.path(), "kou", 2).unwrap().len(), 2);
    let parsed = read_user_attachments(
        "look [file docs/a.pdf (application/pdf)] [audio v.ogg (transcribed)]: hi",
    )
    .unwrap();
    assert_eq!(
        (parsed.text.as_str(), parsed.attachments[0].mime.as_str()),
        ("look hi", "application/pdf")
    );
    assert_eq!(
        read_user_attachment("[audio v.ogg (transcribed)]: hi")
            .unwrap()
            .text,
        "hi"
    );

    let send = assistant("[tool:send_message]", None);
    let delivered = tool_row(r#"{"delivered":true}"#, None);
    let bubble_call = assistant(
        "[tool:send_message]",
        Some(role_raw(
            "assistant",
            json!([
                {"type": "tool-call", "toolName": "send_message", "toolCallId": "send",
                 "input": {"bubbles": [{"media": ["report.pdf"]}, {"text": "Summary"}]}}
            ]),
        )),
    );
    let bubble_result = tool_row(
        "",
        Some(role_raw(
            "tool",
            json!([
                {"type": "tool-result", "toolName": "send_message", "toolCallId": "send",
                 "output": {"type": "json", "value": {"delivered": true}}}
            ]),
        )),
    );
    let prep = assistant(
        "[tool:bash] [tool:read]",
        Some(role_raw(
            "assistant",
            json!([
                {"type": "tool-call", "toolName": "bash", "toolCallId": "bash-1", "input": {}},
                {"type": "tool-call", "toolName": "read", "toolCallId": "read-1", "input": {}}
            ]),
        )),
    );
    let prep_result = tool_row(
        "",
        Some(role_raw(
            "tool",
            json!([
                {"type": "tool-result", "toolName": "read", "toolCallId": "read-1",
                 "output": {"type": "json", "value": {"path": "docs/notes.txt"}}},
                {"type": "tool-result", "toolName": "bash", "toolCallId": "bash-1",
                 "output": {"type": "json", "value": {"command": "ls"}}}
            ]),
        )),
    );
    store
        .append_messages(
            "tools",
            &[
                row(send),
                row(delivered),
                row(assistant("", None)),
                row(assistant(
                    "Done.",
                    Some(role_raw(
                        "assistant",
                        json!([{"type": "text", "text": "Done."}]),
                    )),
                )),
                row(bubble_call),
                row(bubble_result),
                row(assistant(
                    "Private.",
                    Some(role_raw(
                        "assistant",
                        json!([{"type": "reasoning", "text": "hidden"}]),
                    )),
                )),
                row(prep),
                row(prep_result),
                row(assistant("[tool:search_files]", None)),
                row(tool_row(
                    r#"{"path":".","query":"weather","matches":[]}"#,
                    None,
                )),
                row(assistant("[tool:x]", None)),
                row(assistant("Private after the close.", None)),
                row(user("[SILENT]")),
            ],
        )
        .unwrap();
    let entries =
        serde_json::to_value(read_conversation(dir.path(), "tools", 10).unwrap()).unwrap();
    assert_eq!(
        entries,
        json!([
            {"kind": "message", "text": "Done.", "at": at},
            {"kind": "message", "text": "", "media": ["report.pdf"], "at": at},
            {"kind": "message", "text": "Summary", "at": at},
            {"kind": "progress", "text": "", "tool": "bash", "detail": "ls", "at": at},
            {"kind": "progress", "text": "", "tool": "read", "detail": "docs/notes.txt", "at": at},
            {"kind": "progress", "text": "", "tool": "search_files", "detail": "weather", "at": at},
            {"kind": "progress", "text": "", "tool": "x", "at": at}
        ])
    );
}

#[test]
fn transcript_search_uses_fts5_with_literal_queries_and_agent_filters() {
    let (dir, store) = fresh();
    store
        .append_messages("kou", &[user("the key is giraffe"), user("100% safe_yes")])
        .unwrap();
    store
        .append_messages("other", &[user("giraffe also here")])
        .unwrap();
    let mut sessions: Vec<String> = search_transcript(dir.path(), "giraffe", 10, None)
        .unwrap()
        .into_iter()
        .map(|result| result.session)
        .collect();
    sessions.sort();
    assert_eq!(sessions, vec!["kou", "other"]);
    assert_eq!(
        search_transcript(dir.path(), "100% safe_yes", 10, None)
            .unwrap()
            .len(),
        1
    );
    assert!(
        search_transcript(dir.path(), "platypus", 10, None)
            .unwrap()
            .is_empty()
    );
    store
        .append_messages("kou", &[user("second hippo")])
        .unwrap();
    let hippo = search_transcript(dir.path(), "hippo", 10, None).unwrap();
    assert_eq!(hippo.len(), 1);
    assert!(hippo[0].snippet.contains("hippo"));
    let only_kou = search_transcript(dir.path(), "giraffe", 10, Some(&["kou".to_owned()])).unwrap();
    assert_eq!((only_kou.len(), only_kou[0].session.as_str()), (1, "kou"));
}

#[test]
fn chat_search_filters_events_and_falls_back_to_the_transcript() {
    let dir = TempDir::new().unwrap();
    let events = EventStore::open(&dir.path().join("push").join("queue.json")).unwrap();
    let at = chrono::DateTime::parse_from_rfc3339("2026-11-10T12:00:00Z")
        .unwrap()
        .timestamp_millis();
    let add = |value: Value| -> i64 {
        let event: PushEvent = serde_json::from_value(value).unwrap();
        events.append_new(event).unwrap()
    };
    let user_id = add(json!({"id": 0, "kind": "user", "text": "report", "at": at,
        "attachment": {"path": "inbox/a.ogg", "mime": "audio/ogg", "name": "a.ogg"}}));
    add(json!({"id": 0, "kind": "reaction", "messageId": user_id, "emoji": "👍", "at": at}));
    add(json!({"id": 0, "kind": "progress", "tool": "read", "detail": "report", "at": at}));
    add(json!({"id": 0, "kind": "call", "durationSeconds": 10,
        "turns": [{"role": "user", "text": "spoken report", "at": at}], "at": at}));
    add(json!({"id": 0, "kind": "message", "text": "previous report", "at": at - 86_400_000}));
    let found = search_chat(
        dir.path(),
        &ChatSearchInput {
            keyword: Some("report".into()),
            from: Some("2026-11-10T00:00:00Z".into()),
            to: Some("2026-11-11T00:00:00Z".into()),
            ..ChatSearchInput::default()
        },
    )
    .unwrap();
    assert_eq!(found.len(), 2);
    assert_eq!(found[0]["reaction"], json!("👍"));
    assert_eq!(
        found[0]["attachment"],
        json!({"path": "inbox/a.ogg", "mime": "audio/ogg", "name": "a.ogg"})
    );
    assert_eq!(found[1]["kind"], json!("call"));
    let latest = search_chat(
        dir.path(),
        &ChatSearchInput {
            limit: Some(1),
            ..ChatSearchInput::default()
        },
    )
    .unwrap();
    assert_eq!(latest[0]["kind"], json!("call"));
    assert!(
        search_chat(
            dir.path(),
            &ChatSearchInput {
                from: Some("not-a-date".into()),
                ..ChatSearchInput::default()
            }
        )
        .unwrap_err()
        .to_string()
        .contains("Invalid date")
    );
    let question_id = add(json!({"id": 0, "kind": "question", "question": "Confirm?",
        "options": ["Yes", "No"], "at": at, "expiresAt": at + 60_000}));
    add(
        json!({"id": 0, "kind": "view", "viewId": "v-1", "title": "Summary",
        "code": "<p>hello</p>", "format": "html", "at": at}),
    );
    let by_id = search_chat(
        dir.path(),
        &ChatSearchInput {
            id: Some(question_id),
            ..ChatSearchInput::default()
        },
    )
    .unwrap();
    assert_eq!(
        (
            &by_id[0]["kind"],
            &by_id[0]["question"],
            &by_id[0]["options"]
        ),
        (
            &json!("question"),
            &json!("Confirm?"),
            &json!(["Yes", "No"])
        )
    );
    assert!(
        search_chat(
            dir.path(),
            &ChatSearchInput {
                id: Some(99_999),
                ..ChatSearchInput::default()
            }
        )
        .unwrap()
        .is_empty()
    );
    let attached = add(json!({"id": 0, "kind": "user", "text": "look", "at": at,
        "todo": {"id": "t-1", "title": "Find something about Goku", "due": "2026-12-20"}}));
    let by_task = search_chat(
        dir.path(),
        &ChatSearchInput {
            keyword: Some("goku".into()),
            ..ChatSearchInput::default()
        },
    )
    .unwrap();
    assert_eq!((by_task.len(), &by_task[0]["id"]), (1, &json!(attached)));
    let fallback = TempDir::new().unwrap();
    store_at(fallback.path())
        .append_messages("kou", &[user("hello report")])
        .unwrap();
    let rows = search_chat(
        fallback.path(),
        &ChatSearchInput {
            keyword: Some("report".into()),
            ..ChatSearchInput::default()
        },
    )
    .unwrap();
    assert_eq!(
        (&rows[0]["kind"], &rows[0]["text"]),
        (&json!("user"), &json!("hello report"))
    );
}

#[test]
fn forks_copy_conversations_independently_and_record_lineage() {
    let (_dir, store) = fresh();
    store.append_messages("kou", &[user("original")]).unwrap();
    store.save_summary("kou", "parent summary\n", 1).unwrap();
    let child = fork_session(&store, "kou", None).unwrap();
    assert_eq!(
        session_parent(&store, &child.id).unwrap().as_deref(),
        Some("kou")
    );
    assert_eq!(
        fork_chain(&store, &child.id).unwrap(),
        vec!["kou".to_owned(), child.id.clone()]
    );
    assert_eq!(
        store.load_transcript(&child.id).unwrap()[0].content,
        "original"
    );
    assert_eq!(store.summary_body(&child.id).unwrap(), "parent summary\n");
    assert_eq!(store.meta(&child.id).unwrap().cursor, 1);
    store
        .append_messages(&child.id, &[user("child only")])
        .unwrap();
    assert_eq!(
        (
            store.load_transcript("kou").unwrap().len(),
            store.load_transcript(&child.id).unwrap().len()
        ),
        (1, 2)
    );
    let grandchild = fork_session(&store, &child.id, Some("Branch")).unwrap();
    assert_eq!(
        (grandchild.name.as_str(), grandchild.model_profile),
        ("Branch", None)
    );
    assert_eq!(fork_chain(&store, &grandchild.id).unwrap().len(), 3);
    assert_eq!(
        (
            clamp_fork_timeout(None),
            clamp_fork_timeout(Some(5_000)),
            clamp_fork_timeout(Some(0)),
            clamp_fork_timeout(Some(500_000))
        ),
        (60_000, 20_000, 0, 90_000)
    );
}

#[test]
fn checkpoints_save_resume_media_and_clear() {
    let (dir, _) = fresh();
    let store = create_turn_checkpoint_store(dir.path());
    let mut state =
        TurnCheckpoint::new("turn-1", TurnOwner::Chat, "kou", "test", "me", "m1", "hola");
    state.user_message_stored = true;
    let mut controller = TurnCheckpointController::new(store.clone(), state);
    controller.start().unwrap();
    let saved = store.list(TurnOwner::Chat).unwrap();
    assert_eq!((saved.len(), saved[0].text.as_str()), (1, "hola"));
    assert!(active_turn_ids(dir.path()).contains("turn-1"));
    controller.model_call(vec![json!({"role": "user",
        "content": [{"type": "file", "data": {"0": 137, "1": 80, "2": 78}, "mediaType": "image/png"}]})]).unwrap();
    let db = open_db(dir.path()).unwrap();
    let raw_state: String = db
        .query_row(
            "SELECT state FROM turn_checkpoints WHERE owner = 'chat'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let media: i64 = db
        .query_row("SELECT count(*) FROM turn_checkpoint_media", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert!(!raw_state.contains("\"0\":137"));
    assert_eq!(media, 1);
    let restored = store.list(TurnOwner::Chat).unwrap();
    assert_eq!(
        restored[0].messages.as_ref().unwrap()[0]["content"][0]["data"],
        json!([137, 80, 78])
    );
    controller
        .tool_start("c1", "read", json!({"path": "a"}))
        .unwrap();
    controller
        .tool_end("c1", "tool-success", Some(json!({"ok": true})), None)
        .unwrap();
    controller
        .delivery(TurnDeliveryFlags {
            used: true,
            silent: false,
            attempted: Some(true),
        })
        .unwrap();
    let with_call = &store.list(TurnOwner::Chat).unwrap()[0];
    assert_eq!(
        (with_call.calls.len(), with_call.calls[0].result.clone()),
        (1, Some(json!({"ok": true})))
    );
    assert_eq!(with_call.delivery.as_ref().unwrap().attempted, Some(true));
    controller.disarm().unwrap();
    assert!(store.list(TurnOwner::Chat).unwrap().is_empty());
    controller.arm().unwrap();
    assert_eq!(store.list(TurnOwner::Chat).unwrap().len(), 1);
    controller.keep_for_resume();
    assert_eq!(store.list(TurnOwner::Chat).unwrap().len(), 1);
    controller.stop().unwrap();
    assert!(store.list(TurnOwner::Chat).unwrap().is_empty());
    assert!(active_turn_ids(dir.path()).is_empty());
    let mut sub = TurnCheckpoint::new(
        "turn-s",
        TurnOwner::Subagent,
        "session-x",
        "test",
        "me",
        "s",
        "work",
    );
    sub.calls.push(kou::session::SavedCall {
        id: "c".into(),
        name: "x".into(),
        input: json!({}),
        result: None,
        error: None,
    });
    store.save(&sub).unwrap();
    assert_eq!(
        load_subagent_checkpoint(dir.path(), "session-x")
            .unwrap()
            .turn_id,
        "turn-s"
    );
    kou::session::clear_turn_checkpoint(dir.path(), "session-x", Some("turn-s")).unwrap();
    assert!(load_subagent_checkpoint(dir.path(), "session-x").is_none());
    store_at(dir.path()).ensure_sessions().unwrap();
    let deleted = TurnCheckpoint::new(
        "turn-d",
        TurnOwner::Chat,
        "s0123456789abcdef01234567",
        "test",
        "me",
        "d",
        "gone",
    );
    create_turn_checkpoint_store(dir.path())
        .save(&deleted)
        .unwrap();
    assert!(store.list(TurnOwner::Chat).unwrap().is_empty());
    assert!(read_conversation(dir.path(), "kou", 1).unwrap().is_empty());
}

#[test]
fn pending_subagent_results_survive_until_removed() {
    let dir = TempDir::new().unwrap();
    let result = PendingSubagentResult {
        id: "sub-1".into(),
        at: "2026-01-01T00:00:00.000Z".into(),
        ok: true,
    };
    let message = TranscriptMessage::new(TranscriptRole::Assistant, "done");
    record_pending_subagent_result(dir.path(), "kou", &result, &message).unwrap();
    record_pending_subagent_result(dir.path(), "kou", &result, &message).unwrap();
    assert_eq!(
        list_pending_subagent_results(dir.path(), "kou").unwrap(),
        vec![result.clone()]
    );
    assert_eq!(
        store_at(dir.path()).load_transcript("kou").unwrap().len(),
        1
    );
    remove_pending_subagent_result(dir.path(), "kou", &result).unwrap();
    assert!(
        list_pending_subagent_results(dir.path(), "kou")
            .unwrap()
            .is_empty()
    );
}
