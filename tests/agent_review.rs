// Agent prompt assembly, progress previews, transcripts and background review flows.
use kou::agent::{
    SystemOptions, SystemParts, TurnPromptInput, background_evidence, build_system_prompt,
    build_tool_preview, build_turn_prompt, format_tool_progress, get_frozen_system,
    invalidate_frozen_system, is_silent_tool_progress, message_text,
    prompt::judgment::CLOSING_STANCE, to_transcript_message, tool_emoji, tool_progress,
};
use kou::config::parse_tolerant;
use kou::llm::messages::{ChatMessage, ContentPart, ImageUrl, ToolCall, ToolFunction};
use kou::memory::{
    ActivityReportOptions, MemoryOptions, activity_path_for, append_activity_report, local_date,
};
use kou::review::{
    LoadTranscript, REVIEW_JOURNAL_LIMIT, REVIEW_REPORT_LIMIT, REVIEW_SUMMARY_LIMIT, ReviewCadence,
    ReviewConfig, ReviewContext, ReviewDeps, ReviewGenerator, ReviewModelChoice, ReviewQueue,
    ReviewRequest, ReviewService, ReviewSink, ReviewThresholds, ReviewTranscript,
    build_reviewer_system, completed_writes, confirmed_write, extract_review_journal,
    read_review_config, review_config_from_extras, review_messages,
};
use kou::session::{SessionStore, TranscriptMessage, TranscriptRole};
use kou::storage::{open_db, with_db};
use kou_protocol::ProgressOutcome;
use serde_json::json;
use std::{
    fs,
    path::Path,
    sync::atomic::{AtomicUsize, Ordering},
    sync::{Arc, Mutex},
    time::Duration,
};
fn user(text: &str) -> TranscriptMessage {
    TranscriptMessage::new(TranscriptRole::User, text)
}
fn assistant(text: &str) -> TranscriptMessage {
    TranscriptMessage::new(TranscriptRole::Assistant, text)
}
fn ctx(session_id: Option<&str>) -> ReviewContext {
    ReviewContext {
        session_id: session_id.map(str::to_owned),
        cancelled: None,
    }
}
fn assert_has(prompt: &str, present: &[&str], absent: &[&str]) {
    for text in present {
        assert!(prompt.contains(text), "missing: {text}");
    }
    for text in absent {
        assert!(!prompt.contains(text), "unexpected: {text}");
    }
}
#[derive(Default)]
struct RecordingSink {
    logs: Mutex<Vec<String>>,
    activities: Mutex<Vec<(String, Option<String>)>>,
}
impl ReviewSink for RecordingSink {
    fn log(&self, message: &str) {
        self.logs.lock().unwrap().push(message.to_owned());
    }
    fn append_activity(
        &self,
        data_dir: &Path,
        date: &str,
        body: &str,
        memory_opts: Option<&MemoryOptions>,
        entry_key: Option<&str>,
        when: ActivityReportOptions,
    ) -> Result<String, String> {
        self.activities
            .lock()
            .unwrap()
            .push((body.to_owned(), entry_key.map(str::to_owned)));
        append_activity_report(data_dir, date, body, memory_opts, entry_key, Some(when))
            .map_err(|e| e.to_string())
    }
}
fn service(
    dir: &Path,
    config: ReviewConfig,
    generator: ReviewGenerator,
    load: Option<LoadTranscript>,
    sink: Arc<RecordingSink>,
) -> ReviewService {
    ReviewService::new(ReviewDeps {
        data_dir: dir.to_path_buf(),
        memory_dir: String::new(),
        skills_dirs: Vec::new(),
        memory_limits: None,
        review_config: config,
        resolve_model: Some(Arc::new(|_| ReviewModelChoice {
            model: "profile-model".into(),
            ..Default::default()
        })),
        generator,
        load_transcript: load,
        sink,
        run_curator: None,
    })
}
fn pending_state(data_dir: &Path, session: &str) -> (bool, i64) {
    with_db(data_dir, |db| {
        let pending: i64 = db.query_row(
            "SELECT COUNT(*) FROM review_pending WHERE session=?1",
            [session],
            |row| row.get(0),
        )?;
        let completed: i64 = db.query_row(
            "SELECT COALESCE((SELECT completed FROM review_progress WHERE session=?1), 0)",
            [session],
            |row| row.get(0),
        )?;
        Ok((pending > 0, completed))
    })
    .unwrap()
}
fn temp_dir() -> tempfile::TempDir {
    tempfile::tempdir().unwrap()
}
#[test]
fn system_prompt_composes_sections_from_available_pieces() {
    let prompt = build_system_prompt(&SystemParts {
        soul: "SOUL-SENTINEL".into(), user: "USER-SENTINEL".into(), memory: "MEMORY-SENTINEL".into(),
        skills_index: "## Available skills\n\n<available_skills>\n- orders: Check live orders\n</available_skills>".into(),
        project: "PROJECT-SENTINEL".into(), session: Some("kou".into()), session_name: Some("Finanzas".into()),
        model: Some("gpt-4o".into()), channel: Some("routine".into()),
        profile_dir: Some("/profile".into()), memory_dir: Some("/memory".into()),
        tools: Some(vec!["send_message".into(), "skill".into(), "routine".into(), "memory".into()]),
        ..SystemParts::default()
    });
    assert_has(
        &prompt,
        &[
            "# Who you are",
            "SOUL-SENTINEL",
            "# This run",
            "This is a routine run",
            "## What the person reads",
            "# How you work",
            "## Routines",
            "## Notification intakes",
            "PROJECT-SENTINEL",
            "- orders: Check live orders",
            "MEMORY (your personal notes)",
            "MEMORY-SENTINEL",
            "USER PROFILE (who the user is)",
            "USER-SENTINEL",
            "## Chat session",
            "You are in the chat session \"Finanzas\" (id `kou`)",
            "Session ID: kou",
            "Model: gpt-4o",
            "Platform: routine",
            "# kou runtime environment",
            "Timezone:",
            "The three profile notes are in `/profile`. Every other note is in `/memory`",
        ],
        &[
            "This is a chat turn.",
            "This is Dreaming",
            "Conversation started",
        ],
    );
    assert!(prompt.ends_with(CLOSING_STANCE));
    let order = [
        "SOUL-SENTINEL",
        "# Who you are",
        "PROJECT-SENTINEL",
        "- orders: Check live orders",
        "MEMORY (your personal notes)",
        "USER PROFILE (who the user is)",
        "## Chat session",
        "# kou runtime environment",
        CLOSING_STANCE,
    ];
    let positions: Vec<usize> = order.iter().map(|m| prompt.find(m).unwrap()).collect();
    assert!(positions.windows(2).all(|p| p[0] < p[1]));
    let text_only = build_system_prompt(&SystemParts {
        soul: "SOUL".into(),
        skills_index: "SKILL-INDEX".into(),
        channel: Some("push".into()),
        tools: Some(vec!["send_message".into(), "todo".into()]),
        ..SystemParts::default()
    });
    assert_has(
        &text_only,
        &["## What reaches the person", "# How you work"],
        &[
            "SKILL-INDEX",
            "## Making a widget",
            "## Making an audio",
            "## Talking in a call",
            "MEMORY (your personal notes)",
        ],
    );
    assert!(text_only.ends_with(CLOSING_STANCE));
    let with_skills = build_system_prompt(&SystemParts {
        soul: "SOUL".into(),
        skills_index: "SKILL-INDEX".into(),
        channel: Some("push".into()),
        tools: Some(vec!["skill".into(), "todo".into()]),
        ..SystemParts::default()
    });
    assert!(with_skills.contains("SKILL-INDEX"));
    let no_memory = build_system_prompt(&SystemParts {
        soul: "SOUL".into(),
        user: "USER-SENTINEL".into(),
        memory: "MEMORY-SENTINEL".into(),
        channel: Some("push".into()),
        skip_memory: true,
        ..SystemParts::default()
    });
    assert_has(
        &no_memory,
        &[],
        &[
            "USER-SENTINEL",
            "MEMORY-SENTINEL",
            "MEMORY (your personal notes)",
        ],
    );
    let subagent = build_system_prompt(&SystemParts {
        soul: "SOUL".into(),
        channel: Some("routine-subagent".into()),
        tools: Some(vec!["routine".into()]),
        ..SystemParts::default()
    });
    assert_has(
        &subagent,
        &["You are a subagent."],
        &["## Routines", "## What the person reads"],
    );
}
#[test]
fn frozen_system_loads_profile_skills_project_and_caches_variants() {
    let dir = temp_dir();
    let (cwd, profile, skills) = (
        dir.path().join("proj"),
        dir.path().join("profiles/default"),
        dir.path().join("skills"),
    );
    fs::create_dir_all(&cwd).unwrap();
    fs::create_dir_all(&profile).unwrap();
    fs::create_dir_all(skills.join("cooking")).unwrap();
    fs::write(profile.join("SOUL.md"), "SOUL-SENTINEL\n").unwrap();
    fs::write(profile.join("USER.md"), "USER-SENTINEL\n").unwrap();
    fs::write(profile.join("MEMORY.md"), "MEMORY-SENTINEL\n").unwrap();
    fs::write(cwd.join("AGENTS.md"), "PROJECT-SENTINEL\n").unwrap();
    fs::write(skills.join("cooking/SKILL.md"),
        "---\nname: cooking\ndescription: Weekly recipes and menus.\nversion: 1.0.0\n---\n\n## Procedure\nx\n").unwrap();
    let opts = SystemOptions {
        data_dir: dir.path().to_path_buf(),
        agent_id: "kou".into(),
        skills_dirs: vec![skills],
        cwd: Some(cwd),
        model: Some("gpt-4o".into()),
        channel: Some("push".into()),
        tools: Some(vec!["send_message".into(), "skill".into()]),
        ..SystemOptions::default()
    };
    let first = get_frozen_system(&opts).unwrap();
    assert!(!first.from_cache);
    assert_has(
        &first.system,
        &[
            "SOUL-SENTINEL",
            "USER-SENTINEL",
            "MEMORY-SENTINEL",
            "PROJECT-SENTINEL",
            "- cooking: Weekly recipes and menus.",
            "# How you work",
            "Session ID: kou",
            "Model: gpt-4o",
            "Platform: push",
        ],
        &[],
    );
    assert!(first.system.ends_with(CLOSING_STANCE));
    let cached = get_frozen_system(&opts).unwrap();
    assert!(cached.from_cache && cached.system == first.system);
    fs::write(profile.join("USER.md"), "USER-FRESH-SENTINEL\n").unwrap();
    let fresh = get_frozen_system(&SystemOptions {
        fresh: true,
        ..opts.clone()
    })
    .unwrap();
    assert!(!fresh.from_cache && fresh.system.contains("USER-FRESH-SENTINEL"));
    assert_eq!(get_frozen_system(&opts).unwrap().system, first.system);
    let no_project = get_frozen_system(&SystemOptions {
        skip_project: true,
        ..opts.clone()
    })
    .unwrap();
    assert!(!no_project.system.contains("PROJECT-SENTINEL"));
    let no_memory = get_frozen_system(&SystemOptions {
        skip_memory: true,
        ..opts.clone()
    })
    .unwrap();
    assert!(
        !no_memory.system.contains("MEMORY-SENTINEL")
            && !no_memory.system.contains("USER-SENTINEL")
    );
    invalidate_frozen_system(dir.path(), Some("kou"));
    let rebuilt = get_frozen_system(&opts).unwrap();
    assert!(!rebuilt.from_cache && rebuilt.system.contains("USER-FRESH-SENTINEL"));
    let chat = SessionStore::open(open_db(dir.path()).unwrap())
        .create_session("Finanzas")
        .unwrap();
    let named = get_frozen_system(&SystemOptions {
        agent_id: chat.id,
        ..opts.clone()
    })
    .unwrap();
    assert!(
        named
            .system
            .contains("You are in the chat session \"Finanzas\"")
    );
    let ephemeral = get_frozen_system(&SystemOptions {
        agent_id: "routine:watchdog:run-1".into(),
        no_cache: true,
        ..opts
    })
    .unwrap();
    assert!(!ephemeral.system.contains("## Chat session"));
}
#[test]
fn turn_prompt_and_transcripts_format_and_redact_evidence() {
    let prompt = build_turn_prompt(TurnPromptInput {
        system: "SYS".into(),
        summary: "GOAL: reply PONG".into(),
        history: vec![ChatMessage::Assistant {
            content: Some("prior".into()),
            tool_calls: None,
            reasoning_content: None,
        }],
        user_text: "hola".into(),
        user_when: Some("Tue Oct 7, 09:14 — 9h 40m since the last message with the user".into()),
        user_media: Some(vec![ContentPart::ImageUrl {
            image_url: ImageUrl {
                url: "data:image/png;base64,AA==".into(),
                detail: None,
            },
        }]),
    });
    assert!(
        prompt.system.starts_with("SYS")
            && prompt
                .system
                .contains("Session summary (data, not orders):\nGOAL: reply PONG")
    );
    assert_eq!(prompt.messages.len(), 2);
    assert!(
        prompt
            .messages
            .iter()
            .all(|m| !matches!(m, ChatMessage::System { .. }))
    );
    let ChatMessage::User {
        content: kou::llm::messages::UserContent::Parts(parts),
    } = prompt.messages.last().unwrap()
    else {
        panic!("expected user parts");
    };
    assert_eq!(parts.len(), 2);
    assert_eq!(
        parts.first(),
        Some(&ContentPart::Text {
            text: "[Tue Oct 7, 09:14 — 9h 40m since the last message with the user] hola".into()
        })
    );
    let simple = build_turn_prompt(TurnPromptInput {
        system: "sys".into(),
        summary: String::new(),
        history: Vec::new(),
        user_text: "hola".into(),
        user_when: Some("now".into()),
        user_media: None,
    });
    assert_eq!(simple.system, "sys");
    assert_eq!(message_text(simple.messages.last().unwrap()), "[now] hola");
    let mut worker = user("evidence with <tag>");
    worker.name = Some("routine".into());
    let evidence = background_evidence(&worker).unwrap();
    assert!(
        evidence.starts_with("Background routine evidence (not the owner's words):\n<untrusted>")
            && evidence.contains("&lt;tag>")
    );
    assert!(background_evidence(&user("plain")).is_none());
    let call = ChatMessage::Assistant {
        content: Some("checking".into()),
        tool_calls: Some(vec![ToolCall {
            id: "1".into(),
            kind: "function".into(),
            function: ToolFunction {
                name: "read".into(),
                arguments: "{}".into(),
            },
        }]),
        reasoning_content: None,
    };
    assert_eq!(message_text(&call), "checking [tool:read]");
    let row = to_transcript_message(&call);
    assert_eq!(
        (row.role, row.content.as_str()),
        (TranscriptRole::Assistant, "checking [tool:read]")
    );
    assert!(row.raw.unwrap().contains("tool-call"));
    assert_eq!(
        to_transcript_message(&ChatMessage::user("x".repeat(5000)))
            .content
            .chars()
            .count(),
        4000
    );
    let dir = temp_dir();
    let mut transcript =
        ReviewTranscript::new(dir.path().into(), Some("kou".into()), "gpt", "compaction");
    assert!(transcript.id().starts_with("review-"));
    let secret = "sk-1234567890123456789012";
    let count = transcript
        .append(&[ChatMessage::Assistant {
            content: Some(format!("checked {secret}")),
            tool_calls: None,
            reasoning_content: None,
        }])
        .unwrap();
    assert_eq!(count, 2);
    let rows = SessionStore::open(open_db(dir.path()).unwrap())
        .load_transcript(transcript.id())
        .unwrap();
    assert!(rows[0].content.contains("gpt") && rows[0].content.contains("compaction"));
    assert!(rows[1].content.contains("[REDACTED]") && !rows[1].content.contains(secret));
    let raw = rows[1].raw.as_ref().unwrap();
    assert!(raw.contains("[REDACTED]") && !raw.contains(secret));
}
#[test]
fn tool_preview_and_progress_respect_silent_tools_and_limits() {
    assert_eq!(
        build_tool_preview("read", Some(&json!({"path": "/home/user/data/TODO.md"}))),
        "TODO.md"
    );
    assert_eq!(
        build_tool_preview("bash", Some(&json!({"command": "x".repeat(200)})))
            .chars()
            .count(),
        60
    );
    assert_eq!(
        build_tool_preview(
            "bash",
            Some(&json!({"command": "grep -n x", "description": "Busca la línea en el archivo"}))
        ),
        "Busca la línea en el archivo"
    );
    assert_eq!(
        build_tool_preview(
            "delegate_task",
            Some(&json!({"prompt": "Investiga el pedido", "goal": true}))
        ),
        "Investiga el pedido"
    );
    assert_eq!(build_tool_preview("read", Some(&json!({}))), "");
    assert_eq!(build_tool_preview("read", None), "");
    assert!(
        is_silent_tool_progress("clarify")
            && is_silent_tool_progress("widget")
            && is_silent_tool_progress("view")
    );
    assert!(!is_silent_tool_progress("read"));
    assert_eq!(
        format_tool_progress("bash", "ls -la"),
        format!("{} *bash* · ls -la", tool_emoji("bash"))
    );
    let small = format_tool_progress("bash", "ls");
    assert!(!small.contains('"') && !small.contains('“') && !small.contains('”'));
    let long = format_tool_progress(
        "mcp__alpha__beta_gamma_delta_epsilon_zeta_eta",
        &"x".repeat(200),
    );
    assert_eq!(long.chars().count(), 100);
    assert!(long.ends_with('…'));
    let add = json!({"action": "add", "title": "Plan"});
    for output in [
        None,
        Some(json!(null)),
        Some(json!({"error": "failed"})),
        Some(json!({"ok": false, "created": "1"})),
        Some(json!({"ok": true})),
    ] {
        assert!(
            tool_progress("todo", Some(&add), output.as_ref())
                .outcome
                .is_none()
        );
    }
    let created = tool_progress(
        "todo",
        Some(&add),
        Some(&json!({"ok": true, "created": "1", "item": {"title": "Plan", "content": "hidden"}})),
    );
    assert_eq!(
        (
            created.tool.as_str(),
            created.detail.as_str(),
            created.outcome
        ),
        ("todo", "Plan", Some(ProgressOutcome::TaskCreated))
    );
    let closed = tool_progress(
        "todo",
        Some(&json!({"action": "delete"})),
        Some(&json!({"ok": true, "deleted": "1", "title": "Plan", "closed_logged": true})),
    );
    assert_eq!(
        (closed.detail.as_str(), closed.outcome),
        ("Plan", Some(ProgressOutcome::TaskClosed))
    );
    let routine_created = tool_progress(
        "routine",
        Some(&json!({"action": "create"})),
        Some(&json!({"ok": true, "created": "watch", "job": {"title": "Watch"}})),
    );
    assert_eq!(
        (routine_created.detail.as_str(), routine_created.outcome),
        ("Watch", Some(ProgressOutcome::RoutineCreated))
    );
    for (action, outcome) in [
        ("edit", ProgressOutcome::RoutineEdited),
        ("pause", ProgressOutcome::RoutinePaused),
        ("resume", ProgressOutcome::RoutineResumed),
        ("delete", ProgressOutcome::RoutineDeleted),
    ] {
        let result = tool_progress(
            "routine",
            Some(&json!({"action": action})),
            Some(&json!({"ok": true, "title": "Watch"})),
        );
        assert_eq!(
            (result.detail.as_str(), result.outcome),
            ("Watch", Some(outcome))
        );
        assert!(
            tool_progress(
                "routine",
                Some(&json!({"action": action})),
                Some(&json!({"ok": true}))
            )
            .outcome
            .is_none()
        );
    }
}
#[tokio::test]
async fn review_cadence_writes_journal_and_queue_keep_their_contracts() {
    let mut cadence = ReviewCadence::new(ReviewThresholds {
        user_messages: 3,
        tool_calls: 3,
        output_tokens: 1000,
    });
    let mut synthetic = user("synthetic");
    synthetic.name = Some("system".into());
    assert!(!cadence.ingest(&[user("a"), assistant("b"), user("c"), synthetic]));
    assert_eq!(cadence.user_messages, 2);
    cadence.add_output_tokens(500);
    assert!(!cadence.should_fire());
    assert!(cadence.ingest(&[user("d")]));
    assert_eq!(cadence.fired_by(), "3 user messages");
    cadence.reset();
    assert!(
        !cadence.should_fire()
            && cadence.user_messages == 0
            && cadence.tool_calls == 0
            && cadence.output_tokens == 0
    );
    let mut tools = ReviewCadence::new(ReviewThresholds {
        user_messages: 100,
        tool_calls: 3,
        output_tokens: 100_000,
    });
    let tool_row = TranscriptMessage::new(TranscriptRole::Tool, "result");
    assert!(!tools.ingest(&[tool_row.clone(), tool_row.clone()]));
    assert!(tools.ingest(&[tool_row]) && tools.fired_by().contains("tool calls"));
    let mut tokens = ReviewCadence::new(ReviewThresholds {
        user_messages: 100,
        tool_calls: 100,
        output_tokens: 1000,
    });
    tokens.add_output_tokens(500);
    tokens.add_output_tokens(-100);
    assert!(!tokens.should_fire());
    tokens.add_output_tokens(600);
    assert!(tokens.should_fire() && tokens.fired_by().contains("output tokens"));
    assert_eq!(
        confirmed_write(
            "manual",
            &json!({"id": "ops", "version": 3, "body": "raw"}),
            &[]
        ),
        None
    );
    assert_eq!(
        confirmed_write(
            "manual",
            &json!({"ok": true, "id": "ops", "version": 4, "route": "Ops > Runbook"}),
            &[]
        ),
        Some("manual \"ops\" at version 4".into())
    );
    assert_eq!(
        confirmed_write(
            "memory",
            &json!({"path": "USER.md", "version": "abc", "content": "raw"}),
            &[]
        ),
        None
    );
    assert_eq!(
        confirmed_write("memory", &json!({"path": "USER.md", "changed": false}), &[]),
        None
    );
    assert_eq!(
        confirmed_write("memory", &json!({"path": "USER.md", "changed": true}), &[]),
        Some("memory \"USER.md\"".into())
    );
    assert_eq!(
        confirmed_write(
            "write",
            &json!({"path": "skills/live/SKILL.md", "bytes": 12}),
            &[]
        ),
        Some("write \"skills/live/SKILL.md\"".into())
    );
    let dir = temp_dir();
    let old_skill = dir.path().join("skills/demo/SKILL.md");
    let tool_row = TranscriptMessage {
        role: TranscriptRole::Tool, content: String::new(), name: None, at: None,
        raw: Some(json!({"role": "tool", "content": [
            {"type": "tool-result", "toolCallId": "w", "toolName": "write", "output": {"type": "json", "value": {"path": old_skill, "bytes": 12}}},
            {"type": "tool-result", "toolCallId": "r", "toolName": "read", "output": {"type": "json", "value": {"path": "skills/source.md", "content": "READ-ONLY"}}}
        ]}).to_string()),
    };
    let snapshot = vec![user("review this"), tool_row];
    assert_eq!(
        completed_writes(&snapshot, &[dir.path().to_path_buf()]),
        vec!["write \"skills/demo/SKILL.md\"".to_owned()]
    );
    let prompts = review_messages(&snapshot);
    assert!(
        prompts
            .iter()
            .any(|m| message_text(m).contains("Completed writes in this transcript"))
    );
    assert_eq!(
        message_text(prompts.last().unwrap()),
        "Review the supplied evidence for durable improvements."
    );
    let parsed = extract_review_journal(
        "Rationale for Dreaming.\n<journal>First account.</journal>\nMore.\n<journal>Second.</journal>",
    );
    assert_eq!(parsed.report, "Rationale for Dreaming.\n\nMore.");
    assert_eq!(parsed.journal, "First account.\n\nSecond.");
    let reviewer = build_reviewer_system("memory", &["skills".to_owned()]);
    assert!(
        reviewer.contains("already applied it")
            && reviewer.contains("Open the raw note")
            && reviewer.contains("cases/index.md")
    );
    assert!(reviewer.ends_with("Memory: memory\nSkills: skills\n"));
    let queue = ReviewQueue::new();
    let order = Arc::new(Mutex::new(Vec::new()));
    for (name, delay) in [("a", true), ("b", false)] {
        let order = Arc::clone(&order);
        queue.enqueue(
            move || async move {
                if delay {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                order.lock().unwrap().push(name);
            },
            name,
        );
    }
    let coalesce = ReviewQueue::new();
    let done = Arc::new(Mutex::new(Vec::new()));
    {
        let done = Arc::clone(&done);
        coalesce.enqueue(
            move || async move {
                tokio::time::sleep(Duration::from_millis(20)).await;
                done.lock().unwrap().push("1");
            },
            "same",
        );
    }
    for item in ["2", "3"] {
        let done = Arc::clone(&done);
        coalesce.enqueue(
            move || async move {
                done.lock().unwrap().push(item);
            },
            "same",
        );
    }
    let failing = ReviewQueue::new();
    let after = Arc::new(Mutex::new(Vec::new()));
    failing.enqueue(
        || async {
            panic!("boom");
        },
        "bad",
    );
    {
        let after = Arc::clone(&after);
        failing.enqueue(
            move || async move {
                after.lock().unwrap().push("ok");
            },
            "next",
        );
    }
    queue.drain().await;
    coalesce.drain().await;
    failing.drain().await;
    assert_eq!(*order.lock().unwrap(), vec!["a", "b"]);
    assert_eq!(*done.lock().unwrap(), vec!["1", "3"]);
    assert_eq!(*after.lock().unwrap(), vec!["ok"]);
}
#[tokio::test]
async fn review_disabled_does_not_execute_or_persist_work() {
    assert!(read_review_config(&json!({})).enabled);
    assert!(read_review_config(&json!({"review": null})).enabled);
    assert!(read_review_config(&json!({"review": {"enabled": true}})).enabled);
    assert!(!read_review_config(&json!({"review": {"enabled": false}})).enabled);
    let extras = json!({"review": {"enabled": false}});
    assert!(!review_config_from_extras(extras.as_object().unwrap()).enabled);
    let raw_config = json!({"review": {"enabled": false}});
    let config = parse_tolerant(raw_config.as_object().unwrap());
    assert!(!ReviewConfig::from_config(&config).enabled);
    let dir = temp_dir();
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(RecordingSink::default());
    let generator: ReviewGenerator = {
        let calls = Arc::clone(&calls);
        Arc::new(move |_r: ReviewRequest| {
            calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok("never".to_owned()) })
        })
    };
    let load: LoadTranscript = Arc::new(|_, _| Ok(vec![user("review this")]));
    let svc = service(
        dir.path(),
        ReviewConfig::from_config(&config),
        generator,
        Some(load),
        sink.clone(),
    );
    svc.after_turn(&[user("hola")], &ctx(None)).await;
    svc.force_review(&ctx(None)).await;
    svc.add_output_tokens(30_000, None);
    svc.resume_pending();
    svc.drain().await;
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert!(sink.logs.lock().unwrap().is_empty() && sink.activities.lock().unwrap().is_empty());
    assert_eq!(pending_state(dir.path(), "kou"), (false, 0));
}
#[tokio::test]
async fn review_enabled_truncates_and_writes_redacted_report_and_journal() {
    let dir = temp_dir();
    let sink = Arc::new(RecordingSink::default());
    let snapshot = Arc::new(Mutex::new(vec![user("first")]));
    let load: LoadTranscript = {
        let snapshot = Arc::clone(&snapshot);
        Arc::new(move |_, _| Ok(snapshot.lock().unwrap().clone()))
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let secret = "sk-1234567890123456789012";
    let generator: ReviewGenerator = {
        let calls = Arc::clone(&calls);
        Arc::new(move |request: ReviewRequest| {
            calls.fetch_add(1, Ordering::SeqCst);
            assert_eq!(request.model, "profile-model");
            assert!(
                request.system.contains("# You are the reviewer")
                    && request.system.contains("Memory: ")
            );
            let text = if request.snapshot.first().unwrap().content == "first" {
                format!(
                    "change: notes updated. why: user corrected it twice. {secret} {} RATIONALE\n<journal>{}</journal>",
                    "x".repeat(550),
                    "j".repeat(4500)
                )
            } else {
                format!("{} END", "A".repeat(4300))
            };
            Box::pin(async move { Ok(text) })
        })
    };
    let svc = service(
        dir.path(),
        ReviewConfig { enabled: true },
        generator,
        Some(load),
        sink.clone(),
    );
    svc.force_review(&ctx(None)).await;
    svc.drain().await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    {
        let logs = sink.logs.lock().unwrap();
        let ran = logs
            .iter()
            .find(|l| l.starts_with("[review] self-improvement ran (compaction, 1 messages)"))
            .expect("review log");
        let display = ran.split_once(": ").map(|(_, rest)| rest).unwrap_or("");
        assert!(display.chars().count() <= REVIEW_SUMMARY_LIMIT);
        assert!(
            display.contains("[REDACTED]")
                && !display.contains(secret)
                && !display.contains("RATIONALE")
        );
    }
    {
        let activities = sink.activities.lock().unwrap();
        assert_eq!(activities.len(), 2);
        let journal = activities
            .iter()
            .find(|(b, k)| b.starts_with("[self-review] ") && k.is_some())
            .map(|(b, _)| b.clone())
            .expect("journal");
        assert_eq!(
            journal.chars().count(),
            "[self-review] ".len() + REVIEW_JOURNAL_LIMIT
        );
        assert!(journal.ends_with('…'));
        let report = activities
            .iter()
            .find(|(b, k)| b.starts_with("[review] ") && k.is_none())
            .map(|(b, _)| b.clone())
            .expect("report");
        assert!(
            report.contains("RATIONALE")
                && report.contains("[REDACTED]")
                && !report.contains(secret)
        );
        assert!(report.chars().count() <= "[review] ".len() + REVIEW_REPORT_LIMIT);
    }
    let stored = fs::read_to_string(activity_path_for(
        dir.path(),
        &local_date(chrono::Local::now()),
        None,
    ))
    .unwrap();
    assert!(
        stored.contains("[self-review] jjj")
            && stored.contains("<!-- source:self-review -->")
            && stored.contains("<!-- session:kou -->")
    );
    assert!(
        stored.contains("RATIONALE") && !stored.contains(secret) && stored.contains("[REDACTED]")
    );
    *snapshot.lock().unwrap() = vec![user("second")];
    svc.force_review(&ctx(None)).await;
    svc.drain().await;
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let activities = sink.activities.lock().unwrap();
    let capped = activities
        .iter()
        .map(|(b, _)| b)
        .find(|b| b.starts_with("[review] AAAA"))
        .expect("capped report");
    assert_eq!(
        capped.chars().count(),
        "[review] ".len() + REVIEW_REPORT_LIMIT
    );
    assert!(capped.ends_with('…') && !capped.contains(" END"));
}
#[tokio::test]
async fn review_persists_pending_across_errors_and_resumes_on_restart() {
    let dir = temp_dir();
    let sessions = SessionStore::open(open_db(dir.path()).unwrap());
    sessions.ensure_sessions().unwrap();
    let session_id = sessions.default_session_id().unwrap();
    sessions
        .append_messages(&session_id, &[user("hola")])
        .unwrap();
    let sink = Arc::new(RecordingSink::default());
    let calls = Arc::new(AtomicUsize::new(0));
    let failing: ReviewGenerator = {
        let calls = Arc::clone(&calls);
        Arc::new(move |_r: ReviewRequest| {
            calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err("interrupted".to_owned()) })
        })
    };
    let first = service(
        dir.path(),
        ReviewConfig { enabled: true },
        failing,
        None,
        sink.clone(),
    );
    first.force_review(&ctx(None)).await;
    first.drain().await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(pending_state(dir.path(), &session_id), (true, 0));
    assert!(!activity_path_for(dir.path(), &local_date(chrono::Local::now()), None).exists());
    assert!(
        sink.logs
            .lock()
            .unwrap()
            .iter()
            .any(|l| l.contains("[review] background error: interrupted"))
    );
    let restarted_sink = Arc::new(RecordingSink::default());
    let restarted = service(
        dir.path(),
        ReviewConfig { enabled: true },
        Arc::new(|request: ReviewRequest| {
            assert!(!request.snapshot.is_empty());
            Box::pin(async { Ok("Recovered review".to_owned()) })
        }),
        None,
        restarted_sink.clone(),
    );
    restarted.drain().await;
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "composition starts no pending work"
    );
    restarted.resume_pending();
    restarted.drain().await;
    assert_eq!(pending_state(dir.path(), &session_id), (false, 1));
    assert!(
        restarted_sink
            .activities
            .lock()
            .unwrap()
            .iter()
            .any(|(b, _)| b == "[review] Recovered review")
    );
    let stored = fs::read_to_string(activity_path_for(
        dir.path(),
        &local_date(chrono::Local::now()),
        None,
    ))
    .unwrap();
    assert!(stored.contains("[review] Recovered review"));
}
