// Bootstrap/lifecycle with the instance lock, review/todo-review wiring, routine prompts and
// notifications, and routine tools by model profile.
use std::collections::BTreeMap;
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use chrono::Local;
use kou::app::lifecycle::{
    GatewayStop, RoutineStop, StopDeps, SubagentStop, ToolsStop, create_stop_handler,
};
use kou::app::routine::{
    NOTIFICATION_MESSAGE_NAME, PushFns, RoutineNotifyDeps, RoutinePromptDeps, RoutineRole,
    build_routine_system, create_routine_notify, default_routine_jobs, delivery_target,
    notification_case_text, notification_turn_id, parse_notification_turn_id, previous_day,
    save_notification_result, without_routine_tools,
};
use kou::app::todo_review::{
    TodoReviewDeps, TodoReviewNotification, TodoReviewOutcome, TodoReviewer,
};
use kou::app::{
    AppState, LOCKED_MESSAGE, RoutineModelChoice, acquire_instance_lock, bootstrap_app_with,
    create_app_state, routine_agenda,
};
use kou::config::Config;
use kou::memory::MemoryLimits;
use kou::routine::{
    ChannelDelivery, JobOutcome, NotificationCase, NotificationEvent, NotificationMarker,
    RoutineJob, RoutineRunner, RoutineScheduler, Schedule, default_dreaming_record,
    load_routine_jobs, notification_session,
};
use kou::session::SessionStore;
use kou::storage::open_db;
use tempfile::TempDir;

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

#[test]
fn bootstrap_seeds_defaults_holds_the_lock_and_ordered_shutdown_releases_it_once() {
    let dir = TempDir::new().unwrap();
    let cwd = dir.path();
    let config = Config {
        data_dir: "data".to_owned(),
        ..Config::default()
    };
    let base = Arc::new(bootstrap_app_with(cwd, config, &BTreeMap::new()).unwrap());
    assert!(base.data_dir.join("kou.db").exists());
    assert!(base.data_dir.join("instance.lock").exists());
    assert!(base.holds_instance_lock());
    let jobs = load_routine_jobs(&base.data_dir).unwrap();
    let names: Vec<&str> = jobs.iter().map(|job| job.name.as_str()).collect();
    assert!(names.contains(&"dreaming"));
    assert!(names.contains(&"journal-close"));
    assert!(base.state.voice_choice.provider.is_none());

    let second = acquire_instance_lock(&base.data_dir);
    let error = match second {
        Ok(_) => panic!("second lock must fail while the app holds it"),
        Err(error) => error,
    };
    assert_eq!(error, LOCKED_MESSAGE);

    let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));
    let push = |label: &'static str| {
        let order = order.clone();
        let sync: Arc<dyn Fn() + Send + Sync> = Arc::new(move || order.lock().unwrap().push(label));
        sync
    };
    let push_async = |label: &'static str| {
        let order = order.clone();
        let hook: kou::app::lifecycle::AsyncHook = Arc::new(move || {
            let order = order.clone();
            Box::pin(async move {
                order.lock().unwrap().push(label);
            })
        });
        hook
    };
    let base_for_release = base.clone();
    let order_for_release = order.clone();
    let mut deps = StopDeps::new(Arc::new(move || {
        order_for_release.lock().unwrap().push("release");
        base_for_release.release_instance_lock();
    }));
    deps.telemetry_stop = push("telemetry");
    deps.health_stop = Some(push("health"));
    deps.routine = Some(RoutineStop {
        stop: push("routine_stop"),
        drain: push_async("routine_drain"),
    });
    deps.mcp_stop = Some(push("mcp"));
    deps.subagents = Some(SubagentStop {
        abort: push("subagents_abort"),
        drain: push_async("subagents_drain"),
    });
    deps.gateway = Some(GatewayStop {
        close: push("gateway_close"),
        abort_in_progress: push("gateway_abort"),
        drain: push_async("gateway_drain"),
    });
    deps.channels = vec![push_async("channel")];
    deps.curator_stop = Some(push("curator"));
    deps.tools = Some(ToolsStop {
        processes: push_async("processes"),
        browser: push_async("browser"),
        mcp: push_async("tools_mcp"),
    });
    deps.review_queue_drain = Some(push_async("review_drain"));

    let stop = create_stop_handler(deps);
    let rt = runtime();
    rt.block_on(stop.stop());
    rt.block_on(stop.stop());
    let recorded = order.lock().unwrap().clone();
    let count = |label: &str| recorded.iter().filter(|item| **item == label).count();
    for label in [
        "telemetry",
        "routine_stop",
        "routine_drain",
        "gateway_close",
        "gateway_drain",
        "subagents_abort",
        "subagents_drain",
        "channel",
        "gateway_abort",
        "curator",
        "processes",
        "browser",
        "tools_mcp",
        "review_drain",
        "release",
    ] {
        assert_eq!(count(label), 1, "expected one {label} in {recorded:?}");
    }
    let position = |label: &str| recorded.iter().position(|item| *item == label).unwrap();
    assert!(position("telemetry") < position("routine_stop"));
    assert!(position("routine_stop") < position("gateway_close"));
    assert!(position("gateway_abort") < position("gateway_drain"));
    assert!(position("tools_mcp") < position("release"));
    assert_eq!(recorded.last(), Some(&"release"));
    assert!(!base.holds_instance_lock());
    let relocked = acquire_instance_lock(&base.data_dir).unwrap();
    relocked.release();
}

#[test]
fn app_state_reads_saved_voice_stt_search_and_tuning_choices() {
    let dir = TempDir::new().unwrap();
    let data = dir.path();
    fs::write(
        data.join("voice.json"),
        r#"{"provider":"piper","language":"es"}"#,
    )
    .unwrap();
    fs::write(
        data.join("stt.json"),
        r#"{"provider":"openai","model":"whisper-1"}"#,
    )
    .unwrap();
    fs::write(
        data.join("search.json"),
        r#"{"embedder":{"provider":"http","baseUrl":"https://e.example.test","model":"m"}}"#,
    )
    .unwrap();
    fs::write(data.join("tuning.json"), r#"{"compactionThreshold":0.55}"#).unwrap();
    let config = Config::default();
    let state = create_app_state(&config, data);
    assert_eq!(state.voice_choice.provider.as_deref(), Some("piper"));
    assert_eq!(state.stt_choice.provider.as_deref(), Some("openai"));
    assert_eq!(
        state
            .search_choice
            .embedder
            .as_ref()
            .unwrap()
            .provider
            .as_deref(),
        Some("http")
    );
    assert_eq!(state.compaction_threshold, 0.55);
    let _: AppState = state;
}

struct SilentRunner;

impl RoutineRunner for SilentRunner {
    fn run(
        &self,
        _job: RoutineJob,
        _scheduled_at: Option<chrono::DateTime<Local>>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = JobOutcome> + Send + '_>> {
        Box::pin(async { JobOutcome::success() })
    }
}

#[test]
fn default_routines_agenda_previous_day_and_prompt_roles_are_wired() {
    let dir = TempDir::new().unwrap();
    let data = dir.path();
    let now = "2026-01-01T00:00:00.000Z";
    let defaults = default_routine_jobs(now);
    let names: Vec<&str> = defaults.iter().map(|job| job.name.as_str()).collect();
    assert_eq!(names, vec!["dreaming", "journal-close"]);
    assert!(defaults.iter().all(RoutineJob::is_system));
    assert_eq!(
        defaults[0].schedule,
        Schedule::Daily {
            hour: 3,
            minute: 50
        }
    );

    let mut digest_job = default_dreaming_record(now);
    digest_job.name = "digest".to_owned();
    digest_job.title = Some("Daily digest".to_owned());
    digest_job.system = None;
    digest_job.schedule = Schedule::Daily { hour: 8, minute: 0 };
    digest_job.prompt = "Review notes.".to_owned();
    digest_job.session_id = Some("chat".to_owned());
    digest_job.profile = Some("work".to_owned());
    digest_job.notifications = Some(kou::routine::RoutineNotifications {
        script_path: "collect.mjs".to_owned(),
        runtime: None,
        interval_ms: 60_000,
        prompt: "Read events.".to_owned(),
        target: None,
        cooldown_ms: None,
        max_wait_ms: None,
    });
    kou::routine::seed_default_routine_jobs(data).unwrap();
    let mut records = load_routine_jobs(data).unwrap();
    records.push(digest_job);
    kou::routine::save_routine_jobs(data, &records).unwrap();
    let mut scheduler = RoutineScheduler::new(data, Arc::new(SilentRunner));
    scheduler.sync(&load_routine_jobs(data).unwrap());
    let agenda = routine_agenda(data, &scheduler).unwrap();
    let digest = agenda.iter().find(|item| item.id == "digest").unwrap();
    assert_eq!(digest.name, "Daily digest");
    assert_eq!(digest.event_interval_ms, Some(60_000));
    assert_eq!(digest.session_id.as_deref(), Some("chat"));
    assert_eq!(digest.model_profile.as_deref(), Some("work"));
    assert_eq!(digest.prompt.as_deref(), Some("Review notes."));
    let dreaming = agenda.iter().find(|item| item.id == "dreaming").unwrap();
    assert!(dreaming.system);
    assert_eq!(dreaming.title_code.as_deref(), Some("dreaming"));
    assert_eq!(dreaming.model_profile, None);
    assert_eq!(dreaming.session_id, None);

    let (start, end) = previous_day(Local::now());
    assert!((end - start).num_minutes() >= 23 * 60);
    assert_eq!(end.date_naive(), Local::now().date_naive());

    let data_dir = dir.path().join("state");
    fs::create_dir_all(&data_dir).unwrap();
    let prompt_deps = RoutinePromptDeps {
        data_dir: data_dir.clone(),
        skills_dirs: Vec::new(),
        memory_dir: None,
        memory_limits: MemoryLimits {
            user: Some(1375),
            memory: Some(2200),
        },
        workdir_root: None,
        get_model: Box::new(|| "openai/gpt-base".to_owned()),
        model_for: Box::new(|profile: Option<&str>| RoutineModelChoice {
            model: match profile {
                Some("work") => "openai/gpt-work".to_owned(),
                _ => "openai/gpt-base".to_owned(),
            },
            ..RoutineModelChoice::default()
        }),
    };
    let tools = vec!["read".to_owned(), "send_message".to_owned()];
    let routine = build_routine_system(
        &prompt_deps,
        "openai/gpt-base",
        &tools,
        RoutineRole::Routine,
        None,
    )
    .unwrap();
    assert!(routine.contains("# Working a routine"));
    assert!(routine.contains("Model: openai/gpt-base"));
    let dreaming = build_routine_system(
        &prompt_deps,
        "openai/gpt-base",
        &tools,
        RoutineRole::Dreaming,
        Some(&data_dir.join("dreaming").join("01-01-2026")),
    )
    .unwrap();
    assert!(dreaming.contains("# Dreaming"));
    assert!(dreaming.contains("You are reviewing"));
    assert!(dreaming.contains("log.md"));
    let review = build_routine_system(
        &prompt_deps,
        "openai/gpt-base",
        &tools,
        RoutineRole::TodoReview,
        None,
    )
    .unwrap();
    assert!(review.contains("# Isolated task review"));
}

#[test]
fn notification_turns_ids_case_text_round_trip_and_notify_delivery() {
    let dir = TempDir::new().unwrap();
    let data = dir.path();
    let mut job = default_dreaming_record("2026-01-01T00:00:00.000Z");
    job.name = "notifier".to_owned();
    job.prompt = "Watch the inbox.".to_owned();
    job.notifications = Some(kou::routine::RoutineNotifications {
        script_path: "collect.mjs".to_owned(),
        runtime: None,
        interval_ms: 30_000,
        prompt: "Tell me about payments.".to_owned(),
        target: Some("session".to_owned()),
        cooldown_ms: None,
        max_wait_ms: None,
    });
    let item = NotificationCase {
        id: "case-1".to_owned(),
        revision: 2,
        group: "billing <urgent>".to_owned(),
        opened_at: 0,
        due_at: 0,
        events: vec![NotificationEvent {
            id: "e1".to_owned(),
            at: "2026-01-01T00:00:00.000Z".to_owned(),
            snapshot: "paid <script>".to_owned(),
        }],
    };
    let text = notification_case_text(&job, &item, true);
    assert!(text.contains("Group \"billing \\u003curgent>\""));
    assert!(text.contains("Trusted assignment:\nWatch the inbox."));
    assert!(text.contains("Tell me about payments."));
    assert!(text.contains("<untrusted>"));
    assert!(!text.contains("<script>"));
    assert!(text.contains("\\u003cscript>"));

    let id = notification_turn_id(&job, &item.id, item.revision);
    assert!(id.starts_with(&format!("{NOTIFICATION_MESSAGE_NAME}:case-1:2:")));
    let parsed = parse_notification_turn_id(&id).unwrap();
    assert_eq!(parsed.case_id, "case-1");
    assert_eq!(parsed.revision, 2);
    assert_eq!(parsed.version.len(), 16);
    assert!(parse_notification_turn_id("other:case-1:2:abc").is_none());
    assert!(parse_notification_turn_id("routine_notification:case-1:-1:abc").is_none());

    save_notification_result(
        data,
        &job,
        &NotificationMarker {
            id: "case-1".to_owned(),
            revision: 2,
        },
        "success",
    );
    let saved = notification_session(
        data,
        "notifier",
        &NotificationMarker {
            id: "case-1".to_owned(),
            revision: 2,
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(saved.report.unwrap().status.as_deref(), Some("success"));
    assert_eq!(saved.phase, kou::routine::RoutinePhase::Complete);

    type RecordedNotices = Arc<Mutex<Vec<(String, Option<String>)>>>;
    let recorded: RecordedNotices = Arc::new(Mutex::new(Vec::new()));
    let recorded_clone = recorded.clone();
    let deps = RoutineNotifyDeps {
        push: None,
        record_notice: Arc::new(move |text, session| {
            recorded_clone.lock().unwrap().push((text, session));
            Box::pin(async { Ok::<(), String>(()) })
        }),
    };
    let notify = create_routine_notify(deps);
    let target = delivery_target(
        "chat-1",
        Some(kou::routine::RoutineView {
            title: "Heads up".to_owned(),
            code: "<p>ok</p>".to_owned(),
            format: kou::routine::ViewFormat::Html,
        }),
    );
    let result = runtime()
        .block_on(notify("body".to_owned(), target))
        .unwrap()
        .unwrap();
    assert_eq!(result.status, ChannelDelivery::Delivered);
    assert_eq!(recorded.lock().unwrap()[0].0, "Heads up");
    assert_eq!(recorded.lock().unwrap()[0].1.as_deref(), Some("chat-1"));

    let sent = Arc::new(AtomicUsize::new(0));
    let sent_clone = sent.clone();
    let notices = Arc::new(AtomicUsize::new(0));
    let notices_clone = notices.clone();
    let deps = RoutineNotifyDeps {
        push: Some(PushFns {
            send: Arc::new(move |_text, _session| {
                sent_clone.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok::<ChannelDelivery, String>(ChannelDelivery::Queued) })
            }),
            show_view: None,
        }),
        record_notice: Arc::new(move |_text, _session| {
            notices_clone.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok::<(), String>(()) })
        }),
    };
    let notify = create_routine_notify(deps);
    let result = runtime()
        .block_on(notify("body".to_owned(), delivery_target("chat-1", None)))
        .unwrap()
        .unwrap();
    assert_eq!(result.status, ChannelDelivery::Queued);
    assert_eq!(sent.load(Ordering::SeqCst), 1);
    assert_eq!(notices.load(Ordering::SeqCst), 0);
}

#[test]
fn routine_tools_exclude_user_facing_tools_and_resolve_model_by_profile() {
    let mut tools = BTreeMap::new();
    for name in ["read", "clarify", "send_message", "memory"] {
        tools.insert(name.to_owned(), name.to_owned());
    }
    let filtered = without_routine_tools(&tools);
    assert_eq!(
        filtered.keys().map(String::as_str).collect::<Vec<_>>(),
        vec!["memory", "read"]
    );
    assert!(tools.contains_key("send_message"));

    let dir = TempDir::new().unwrap();
    let mut config = Config::default();
    let default_profile = config.model_profiles.get_mut("default").unwrap();
    default_profile.primary.provider = "openai".to_owned();
    default_profile.primary.model = "gpt-base".to_owned();
    let mut work = default_profile.clone();
    work.name = "Work".to_owned();
    work.primary.model = "gpt-work".to_owned();
    work.fallback = Some(kou::config::model_profiles::ModelTarget {
        provider: "openai".to_owned(),
        model: "gpt-mini".to_owned(),
        reasoning: "low".to_owned(),
        context_window: Some(8_000),
    });
    config.model_profiles.insert("work".to_owned(), work);
    let models = kou::app::models::ModelsSubsystem::new(&config, dir.path());
    let choice = models.model_for_profile("work");
    assert_eq!(choice.model, "openai/gpt-work");
    assert_eq!(choice.fallback, "openai/gpt-mini");
    assert_eq!(choice.profile, "work");
    assert_eq!(models.resolve_profile_id("Work").as_deref(), Some("work"));
}

#[test]
fn todo_review_skips_missing_or_silent_runs_logs_reports_and_fails_loudly() {
    let dir = TempDir::new().unwrap();
    let data = dir.path();
    let store = SessionStore::open(open_db(data).unwrap());
    store.ensure_sessions().unwrap();
    let session_id = store.default_session_id().unwrap();

    let run_calls = Arc::new(AtomicUsize::new(0));
    let run_calls_clone = run_calls.clone();
    let run_outcome = Arc::new(Mutex::new(TodoReviewOutcome {
        text: "Hello there".to_owned(),
        used: true,
        silent: false,
    }));
    let run_outcome_clone = run_outcome.clone();
    let run: kou::app::todo_review::TodoReviewRunner = Arc::new(move |_model, _text| {
        run_calls_clone.fetch_add(1, Ordering::SeqCst);
        let outcome = run_outcome_clone.lock().unwrap().clone();
        Box::pin(async move { Ok::<TodoReviewOutcome, String>(outcome) })
    });
    let notify_error = Arc::new(Mutex::new(None::<String>));
    let notify_error_clone = notify_error.clone();
    let notify: kou::app::todo_review::TodoReviewNotify = Arc::new(move |_text, _session| {
        let error = notify_error_clone.lock().unwrap().clone();
        Box::pin(async move {
            Ok(TodoReviewNotification {
                status: Some(ChannelDelivery::Delivered),
                error,
            })
        })
    });
    let reviewer = TodoReviewer::new(TodoReviewDeps {
        data_dir: data.to_path_buf(),
        run,
        notify,
    });
    let rt = runtime();
    let result = rt
        .block_on(reviewer.run("look at tasks", session_id.as_str()))
        .unwrap();
    assert!(result.delivered && !result.queued && !result.silent);
    assert_eq!(run_calls.load(Ordering::SeqCst), 1);
    let activity = fs::read_dir(data.join("profiles/default/activity"))
        .ok()
        .and_then(|entries| entries.flatten().next())
        .and_then(|entry| fs::read_to_string(entry.path()).ok())
        .unwrap_or_default();
    assert!(
        activity.contains("[todo-review] Hello there"),
        "activity: {activity}"
    );

    let skipped_missing = rt
        .block_on(reviewer.run("look", "missing-session"))
        .unwrap();
    assert!(skipped_missing.silent);

    *run_outcome.lock().unwrap() = TodoReviewOutcome {
        text: "[SILENT]".to_owned(),
        used: true,
        silent: true,
    };
    let silent = rt
        .block_on(reviewer.run("look", session_id.as_str()))
        .unwrap();
    assert!(silent.silent);
    assert_eq!(
        run_calls.load(Ordering::SeqCst),
        2,
        "skipped runs never call the model"
    );

    *run_outcome.lock().unwrap() = TodoReviewOutcome {
        text: "New notice".to_owned(),
        used: true,
        silent: false,
    };
    let failing = TodoReviewer::new(TodoReviewDeps {
        data_dir: data.to_path_buf(),
        run: Arc::new(|_, _| {
            Box::pin(async {
                Ok::<TodoReviewOutcome, String>(TodoReviewOutcome {
                    text: "New notice".to_owned(),
                    used: true,
                    silent: false,
                })
            })
        }),
        notify: Arc::new(|_, _| {
            Box::pin(async {
                Ok::<TodoReviewNotification, String>(TodoReviewNotification {
                    status: Some(ChannelDelivery::Failed),
                    error: Some("boom".to_owned()),
                })
            })
        }),
    });
    let error = rt
        .block_on(failing.run("look", session_id.as_str()))
        .unwrap_err();
    assert!(error.contains("todo review delivery failed: boom"));
}
