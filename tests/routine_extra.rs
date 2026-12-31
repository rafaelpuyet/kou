// Routine extras: notifications, scripts/noAgent, manual runs, sessions, path repair,
// lifecycle take/restore/catch-up and the routine tool through the registry.
use std::fs;
use std::sync::{Arc, Mutex};

use chrono::{Duration, Local, Timelike, Utc};
use futures_util::future::BoxFuture;
use kou::routine::{
    CollectorDeps, NotificationBatch, NotificationInboxJob, NotificationMarker, PathRepairInput,
    RoutineExecution, RoutineJob, RoutineJobDef, RoutineJobToolDeps, RoutineNotifications,
    RoutinePhase, RoutineReport, RoutineRunnerDeps, RoutineScriptResult, RoutineScriptRunner,
    Schedule, append_execution, begin_routine_session, create_notification_collector,
    create_routine_job, delete_routine_job, end_manual_routine, finish_routine_call,
    get_notification_case, get_notification_cursor, ingest_notification_batch,
    latest_routine_session, list_active_routine_sessions, list_notification_cases,
    load_routine_jobs, log_state, manual_routine_running, mark_notification_dispatched,
    notification_session, parse_notification_batch, repair_saved_path, restore_routines_at,
    routine_session_destination, routine_tool, run_manual_routine, run_routine_tick,
    save_routine_call, save_routine_session, start_manual_routine, state_file_path, take_routines,
    undo_saved_path, validate_notifications,
};
use kou::tools::{Policy, PolicyOptions, ToolRegistry};
use serde_json::{Value, json};
use tempfile::TempDir;

fn policy() -> Policy {
    Policy::new(PolicyOptions::default())
}

fn notifications(cooldown: Option<i64>) -> RoutineNotifications {
    RoutineNotifications {
        script_path: "collect.mjs".into(),
        runtime: None,
        interval_ms: 1000,
        prompt: "Read the events and decide.".into(),
        target: None,
        cooldown_ms: cooldown,
        max_wait_ms: cooldown.map(|_| 60_000),
    }
}

fn inbox_job(config: RoutineNotifications) -> NotificationInboxJob {
    NotificationInboxJob {
        name: "watch".into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        notifications: Some(config),
    }
}

fn event(id: &str, group: Option<&str>, snapshot: &str) -> kou::routine::NotificationBatchEvent {
    kou::routine::NotificationBatchEvent {
        id: id.into(),
        group: group.map(str::to_owned),
        at: "2026-12-02T10:00:00Z".into(),
        snapshot: snapshot.into(),
    }
}

fn script_job(name: &str, script: Option<&str>, no_agent: bool, prompt: &str) -> RoutineJob {
    kou::routine::define_routine_job(RoutineJobDef {
        name: name.into(),
        schedule: Some(Schedule::Interval { ms: 60_000 }),
        prompt: prompt.into(),
        script: script.map(str::to_owned),
        no_agent,
        session_id: Some("kou".into()),
        ..RoutineJobDef::default()
    })
    .unwrap()
}

fn script_runner(result: RoutineScriptResult) -> Arc<dyn RoutineScriptRunner> {
    Arc::new(move |_script, _opts| {
        let result = result.clone();
        Box::pin(async move { Ok(result) })
            as BoxFuture<'static, Result<RoutineScriptResult, String>>
    })
}

fn notifying_deps(dir: &std::path::Path, sent: Arc<Mutex<Vec<String>>>) -> RoutineRunnerDeps {
    let mut deps = RoutineRunnerDeps::new(dir);
    deps.workdir_root = Some(dir.to_path_buf());
    deps.policy = Some(policy());
    deps.notify =
        Some(Arc::new(
            move |text,
                  _target|
                  -> BoxFuture<
                'static,
                Result<Option<kou::routine::RoutineNotification>, String>,
            > {
                let sent = sent.clone();
                Box::pin(async move {
                    sent.lock().unwrap().push(text);
                    Ok(None)
                })
            },
        ));
    deps
}

async fn run_tool(registry: &ToolRegistry, args: Value) -> Value {
    let output = registry
        .run(&policy(), None, "routine", args)
        .await
        .unwrap();
    serde_json::from_str(&output.content).unwrap()
}

#[test]
fn notification_config_and_inbox_validate_group_deduplicate_and_backoff() {
    let mut valid = notifications(Some(2_000));
    assert!(validate_notifications(&mut valid).is_ok());
    let mut bad_path = notifications(None);
    bad_path.script_path = "../collect.mjs".into();
    assert!(
        validate_notifications(&mut bad_path)
            .unwrap_err()
            .contains("relative .mjs")
    );
    let mut short = notifications(Some(1_500));
    assert!(
        validate_notifications(&mut short)
            .unwrap_err()
            .contains("twice intervalMs")
    );
    let mut max_only = notifications(None);
    max_only.max_wait_ms = Some(10_000);
    assert!(
        validate_notifications(&mut max_only)
            .unwrap_err()
            .contains("needs cooldownMs")
    );
    let dir = TempDir::new().unwrap();
    let inbox = inbox_job(notifications(None));
    assert_eq!(parse_notification_batch("  ").unwrap().events.len(), 0);
    assert!(parse_notification_batch(r#"{"events":[],"extra":1}"#).is_err());
    let batch = parse_notification_batch(r#"{"cursor":"c1","events":[{"id":"a1","group":"alice","at":"2026-12-02T10:00:00Z","snapshot":" first "},{"id":"a2","group":"alice","at":"2026-12-02T10:00:01Z","snapshot":"second"},{"id":"b1","at":"2026-12-02T10:00:02Z","snapshot":"third"}]}"#).unwrap();
    ingest_notification_batch(dir.path(), &inbox, &batch).unwrap();
    assert_eq!(
        get_notification_cursor(dir.path(), &inbox)
            .unwrap()
            .as_deref(),
        Some("c1")
    );
    ingest_notification_batch(
        dir.path(),
        &inbox,
        &NotificationBatch {
            cursor: None,
            events: vec![event("a1", Some("alice"), "duplicate")],
        },
    )
    .unwrap();
    let cases = list_notification_cases(dir.path(), &inbox, 10, 0).unwrap();
    assert_eq!(cases.len(), 2);
    let alice = cases.iter().find(|case| case.group == "alice").unwrap();
    assert_eq!(
        (
            alice.revision,
            alice.events.len(),
            alice.events[0].snapshot.as_str()
        ),
        (2, 2, "first")
    );
    let case = get_notification_case(dir.path(), &inbox, &alice.id)
        .unwrap()
        .unwrap();
    let bob = cases.iter().find(|case| case.group == "b1").unwrap();
    assert!(mark_notification_dispatched(dir.path(), &inbox, &bob.id, bob.revision).unwrap());
    assert!(mark_notification_dispatched(dir.path(), &inbox, &case.id, case.revision).unwrap());
    assert!(!mark_notification_dispatched(dir.path(), &inbox, &case.id, case.revision).unwrap());
    assert!(
        list_notification_cases(dir.path(), &inbox, 10, 0)
            .unwrap()
            .is_empty()
    );
    kou::routine::release_notification_dispatch(
        dir.path(),
        &inbox,
        &case.id,
        case.revision,
        Some("turn failed"),
    )
    .unwrap();
    assert!(
        list_notification_cases(dir.path(), &inbox, 10, 0)
            .unwrap()
            .is_empty()
    );
    let later = Utc::now().timestamp_millis() + 31_000;
    let released = kou::routine::notification_inbox::list_notification_cases_at(
        dir.path(),
        &inbox,
        10,
        0,
        later,
    )
    .unwrap();
    assert_eq!(released[0].id, case.id);
    let text = kou::routine::notification_case_text(
        &script_job("watch", None, false, "Watch."),
        &case,
        true,
    );
    assert!(text.contains("## Notification case") && text.contains("<untrusted>"));
}

#[tokio::test]
async fn notification_collector_polls_node_and_codemode_and_dispatches_once() {
    let dir = TempDir::new().unwrap();
    let job = create_routine_job(
        dir.path(),
        RoutineJobDef {
            name: "watch".into(),
            schedule: Some(Schedule::Events),
            prompt: "Handle what the watch reports.".into(),
            notifications: Some(notifications(None)),
            session_id: Some("kou".into()),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    let first = json!([event("e1", Some("g1"), "CASE-SENTINEL")]);
    let script = format!(
        "const events = process.env.KOU_NOTIFICATION_CURSOR ? [] : {first};
         console.log(JSON.stringify({{ cursor: 'next', events }}));"
    );
    fs::write(dir.path().join("collect.mjs"), script).unwrap();
    let dispatched: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let copy = dispatched.clone();
    let mut deps = CollectorDeps::new(dir.path(), Arc::new(|_| true));
    deps.workdir_root = Some(dir.path().to_path_buf());
    deps.policy = Some(policy());
    deps.dispatch = Some(Arc::new(move |_job, case| {
        let dispatched = copy.clone();
        Box::pin(async move {
            dispatched
                .lock()
                .unwrap()
                .push(format!("{}:{}", case.group, case.revision));
            Ok(true)
        })
    }));
    let collector = create_notification_collector(deps);
    collector.collect(job.clone()).await.unwrap();
    assert_eq!(*dispatched.lock().unwrap(), vec!["g1:1"]);
    assert_eq!(
        get_notification_cursor(dir.path(), &NotificationInboxJob::from_job(&job))
            .unwrap()
            .as_deref(),
        Some("next")
    );
    collector.collect(job).await.unwrap();
    assert_eq!(dispatched.lock().unwrap().len(), 1);

    let mut config = notifications(None);
    config.script_path = "collector.mjs".into();
    config.runtime = Some("codemode".into());
    let code_job = create_routine_job(
        dir.path(),
        RoutineJobDef {
            name: "codemode".into(),
            schedule: Some(Schedule::Events),
            prompt: "Handle the case.".into(),
            notifications: Some(config),
            session_id: Some("kou".into()),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    fs::write(
        dir.path().join("collector.mjs"),
        "return { cursor: 'c', events: [] };",
    )
    .unwrap();
    let seen = Arc::new(Mutex::new(String::new()));
    let seen_copy = seen.clone();
    let mut deps = CollectorDeps::new(dir.path(), Arc::new(|_| true));
    deps.workdir_root = Some(dir.path().to_path_buf());
    deps.policy = Some(policy());
    deps.run_codemode = Some(Arc::new(move |code| {
        *seen_copy.lock().unwrap() = code;
        Box::pin(async move { Ok(json!({ "cursor": "codemode-cursor", "events": [] })) })
    }));
    create_notification_collector(deps)
        .collect(code_job.clone())
        .await
        .unwrap();
    assert!(
        seen.lock()
            .unwrap()
            .starts_with("const cursor = \"\";\nreturn")
    );
    assert_eq!(
        get_notification_cursor(dir.path(), &NotificationInboxJob::from_job(&code_job))
            .unwrap()
            .as_deref(),
        Some("codemode-cursor")
    );
}

#[tokio::test]
async fn routine_script_runs_no_agent_fails_gates_and_times_out() {
    let dir = TempDir::new().unwrap();
    let sent: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let mut deps = notifying_deps(dir.path(), sent.clone());
    let job = script_job("no-agent", Some("echo hello"), true, "");
    let tick = run_routine_tick(job.clone(), &deps, None).await.unwrap();
    assert!(tick.ok && tick.delivered, "{tick:?}");
    assert_eq!(sent.lock().unwrap().as_slice(), ["hello"]);
    let mut failing = notifying_deps(dir.path(), sent.clone());
    failing.run_script = Some(script_runner(RoutineScriptResult {
        stdout: String::new(),
        stderr: "boom".into(),
        exit_code: 7,
    }));
    let failed = run_routine_tick(job.clone(), &failing, None).await.unwrap();
    assert!(!failed.ok && failed.failure_kind.as_deref() == Some("runtime"));
    assert!(failed.message.contains("Script failed (exit 7)") && failed.message.contains("boom"));
    let mut gated = notifying_deps(dir.path(), sent.clone());
    gated.run_script = Some(script_runner(RoutineScriptResult {
        stdout: r#"{"wakeAgent":false}"#.into(),
        stderr: String::new(),
        exit_code: 0,
    }));
    let silent = run_routine_tick(job, &gated, None).await.unwrap();
    assert!(silent.ok && silent.silent && !silent.delivered);
    deps.script_timeout_ms = Some(1100);
    let slow = script_job(
        "slow",
        Some(if cfg!(windows) {
            "[Threading.Thread]::Sleep(5000)"
        } else {
            "sleep 5"
        }),
        true,
        "",
    );
    let timed_out = run_routine_tick(slow, &deps, None).await.unwrap();
    assert!(
        !timed_out.ok && timed_out.message.contains("timed out"),
        "{}",
        timed_out.message
    );
}

#[tokio::test]
async fn manual_run_persists_session_and_records_execution() {
    let dir = TempDir::new().unwrap();
    let job = create_routine_job(
        dir.path(),
        RoutineJobDef {
            name: "manual".into(),
            schedule: Some(Schedule::Interval { ms: 60_000 }),
            prompt: "Do the work.".into(),
            session_id: Some("kou".into()),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    let mut deps = RoutineJobToolDeps::new(dir.path());
    deps.recover_sessions = true;
    deps.main_model = Some("primary-x".into());
    deps.execute = Some(Arc::new(move |_job, message, opts| {
        assert!(
            message.contains("## Routine run")
                && message.contains("back to the agent that ran this routine")
        );
        if let Some(report) = opts.report {
            let mut report = report.lock().unwrap();
            report.status = Some("success".into());
            report.summary = Some("Done.".into());
        }
        Box::pin(async move { Ok("manual result".into()) })
    }));
    let result = run_manual_routine(&deps, job, None).await.unwrap();
    assert!(result.ok, "{result:?}");
    assert_eq!(result.output.as_deref(), Some("manual result"));
    assert!(result.message.unwrap().contains("primary-x"));
    assert!(
        latest_routine_session(dir.path(), "manual", true)
            .unwrap()
            .is_none()
    );
    let saved = latest_routine_session(dir.path(), "manual", false)
        .unwrap()
        .unwrap();
    assert_eq!(
        (
            saved.phase,
            saved.origin.as_deref(),
            saved.user_message.as_deref()
        ),
        (
            RoutinePhase::Complete,
            Some("manual"),
            result.prompt.as_deref()
        )
    );
    let runs = kou::routine::read_executions(dir.path(), 5, Some("manual"), 0).unwrap();
    assert_eq!(
        (
            runs.last().unwrap().result.as_deref(),
            runs.last().unwrap().summary.as_deref()
        ),
        (Some("returned"), Some("Done."))
    );
    assert!(!manual_routine_running(dir.path(), "manual"));
}

#[test]
fn routine_sessions_persist_active_calls_and_notification_markers() {
    let dir = TempDir::new().unwrap();
    let marker = NotificationMarker {
        id: "case-1".into(),
        revision: 2,
    };
    let job = script_job("watch", None, false, "Watch something.");
    let mut session = begin_routine_session(
        dir.path(),
        "watch",
        Some(job),
        "scheduled",
        Some(marker.clone()),
    )
    .unwrap();
    assert_eq!(
        latest_routine_session(dir.path(), "watch", true)
            .unwrap()
            .unwrap()
            .id,
        session.id
    );
    save_routine_call(
        dir.path(),
        &mut session,
        "call-1",
        "write",
        json!({ "path": "a.txt" }),
    )
    .unwrap();
    finish_routine_call(
        dir.path(),
        &mut session,
        "call-1",
        "tool-result",
        Some(json!({ "ok": true })),
        None,
    )
    .unwrap();
    session.phase = RoutinePhase::Model;
    session.report = Some(RoutineReport::default());
    save_routine_session(dir.path(), &session).unwrap();
    let by_marker = notification_session(dir.path(), "watch", &marker)
        .unwrap()
        .unwrap();
    assert_eq!(
        by_marker.calls.as_ref().unwrap()[0].result,
        Some(json!({ "ok": true }))
    );
    assert_eq!(list_active_routine_sessions(dir.path()).unwrap().len(), 1);
    assert!(
        start_manual_routine(dir.path(), "watch") && !start_manual_routine(dir.path(), "watch")
    );
    assert!(manual_routine_running(dir.path(), "watch"));
    end_manual_routine(dir.path(), "watch");
    assert!(!manual_routine_running(dir.path(), "watch"));
    session.phase = RoutinePhase::Complete;
    save_routine_session(dir.path(), &session).unwrap();
    assert!(
        latest_routine_session(dir.path(), "watch", true)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        latest_routine_session(dir.path(), "watch", false)
            .unwrap()
            .unwrap()
            .phase,
        RoutinePhase::Complete
    );
    assert_eq!(routine_session_destination(dir.path(), None), "kou");
}

#[test]
fn path_repair_backs_up_jobs_and_undo_restores_the_prompt() {
    let dir = TempDir::new().unwrap();
    let old_path = dir.path().join("old").join("stock.csv");
    let new_path = dir.path().join("new").join("stock.csv");
    fs::create_dir_all(new_path.parent().unwrap()).unwrap();
    fs::write(&new_path, "product,stock\n").unwrap();
    let original = format!("Read `{}` and check today's stock.", old_path.display());
    let job = create_routine_job(
        dir.path(),
        RoutineJobDef {
            name: "stock".into(),
            schedule: Some(Schedule::Interval { ms: 60_000 }),
            prompt: original.clone(),
            session_id: Some("kou".into()),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    let at =
        (Utc::now() + Duration::seconds(2)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    append_execution(
        dir.path(),
        &RoutineExecution {
            job: "stock".into(),
            started_at: at.clone(),
            ended_at: at.clone(),
            ok: false,
            result: None,
            summary: None,
            failure_kind: Some("runtime".into()),
            error: Some(format!("ENOENT: {}", old_path.display())),
            skip_reason: None,
            next_run_at: None,
            scheduled_at: None,
            session_id: Some("kou".into()),
        },
    )
    .unwrap();
    let input = PathRepairInput {
        old_path: old_path.to_string_lossy().into_owned(),
        new_path: new_path.to_string_lossy().into_owned(),
        summary: "The owner moved stock.csv.".into(),
        expected_updated_at: job.updated_at.clone(),
    };
    let repaired =
        repair_saved_path(dir.path(), "stock", &input, |path| Ok(path.to_owned()), &at).unwrap();
    let (old_text, new_text) = (old_path.to_string_lossy(), new_path.to_string_lossy());
    assert_eq!(
        repaired.prompt,
        original.replace(old_text.as_ref(), new_text.as_ref())
    );
    assert_eq!(repaired.path_repairs.as_ref().unwrap().len(), 1);
    assert!(dir.path().join("cron").join("jobs.json.bak").is_file());
    assert_eq!(
        load_routine_jobs(dir.path()).unwrap()[0].prompt,
        repaired.prompt
    );
    let at2 =
        (Utc::now() + Duration::seconds(4)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let undone = undo_saved_path(dir.path(), "stock", &at2).unwrap();
    assert_eq!(undone.prompt, original);
    assert_eq!(undone.path_repairs, Some(Vec::new()));
    assert_eq!(load_routine_jobs(dir.path()).unwrap()[0].prompt, original);
}

#[test]
fn take_restore_and_versioned_delete_preserve_routines_and_state() {
    let dir = TempDir::new().unwrap();
    let job = create_routine_job(
        dir.path(),
        RoutineJobDef {
            name: "notes".into(),
            schedule: Some(Schedule::Interval { ms: 60_000 }),
            prompt: "Keep notes.".into(),
            session_id: Some("chat".into()),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    log_state(
        dir.path(),
        "notes",
        "Saved note",
        None,
        Some("2026-01-01T00:00:00.000Z"),
        Some("success"),
    )
    .unwrap();
    let taken = take_routines(dir.path(), "chat").unwrap();
    assert_eq!(taken.len(), 1);
    assert!(taken[0].state.as_deref().unwrap().contains("Saved note"));
    assert!(load_routine_jobs(dir.path()).unwrap().is_empty());
    assert!(!state_file_path(dir.path(), "notes").exists());
    let another = create_routine_job(
        dir.path(),
        RoutineJobDef {
            name: "notes".into(),
            schedule: Some(Schedule::Interval { ms: 60_000 }),
            prompt: "Another routine.".into(),
            session_id: Some("other".into()),
            ..RoutineJobDef::default()
        },
    )
    .unwrap();
    restore_routines_at(dir.path(), &taken, Local::now()).unwrap();
    let records = load_routine_jobs(dir.path()).unwrap();
    let restored = records
        .iter()
        .find(|record| record.name == "notes-2")
        .unwrap();
    assert_eq!(restored.prompt, job.prompt);
    assert!(state_file_path(dir.path(), "notes-2").is_file());
    let version = kou::routine::routine_job_version(&another);
    assert!(delete_routine_job(dir.path(), "notes", &version).unwrap());
    assert!(!delete_routine_job(dir.path(), "notes", &version).unwrap());
}

#[test]
fn catch_up_restores_latest_missed_occurrence_and_waits_for_manual_runs() {
    let dir = TempDir::new().unwrap();
    let now = Local::now();
    let missed = now - Duration::hours(3);
    let schedule = Schedule::Daily {
        hour: missed.hour(),
        minute: missed.minute(),
    };
    let latest = kou::routine::previous_run_at(&schedule, now)
        .unwrap()
        .unwrap();
    let stamp = (latest - Duration::days(1)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    append_execution(
        dir.path(),
        &RoutineExecution {
            job: "daily".into(),
            started_at: stamp.clone(),
            ended_at: stamp,
            ok: true,
            result: Some("delivered".into()),
            summary: None,
            failure_kind: None,
            error: None,
            skip_reason: None,
            next_run_at: None,
            scheduled_at: None,
            session_id: None,
        },
    )
    .unwrap();
    let mut pending = true;
    let next = kou::routine::registry_catchup::resolve_catch_up(
        dir.path(),
        "daily",
        &schedule,
        None,
        &mut pending,
        false,
        now,
    );
    assert_eq!(next, Some(latest));
    assert!(!pending);
    assert!(start_manual_routine(dir.path(), "daily"));
    pending = true;
    assert!(
        kou::routine::registry_catchup::resolve_catch_up(
            dir.path(),
            "daily",
            &schedule,
            None,
            &mut pending,
            false,
            now
        )
        .is_none()
    );
    assert!(pending);
    end_manual_routine(dir.path(), "daily");
}

#[tokio::test]
async fn routine_tool_manages_jobs_through_tool_registry() {
    let dir = TempDir::new().unwrap();
    let mut registry = ToolRegistry::new();
    registry
        .register(routine_tool(RoutineJobToolDeps::new(dir.path())))
        .unwrap();
    let created = run_tool(&registry, json!({ "action": "create", "name": "daily", "title": "Daily report", "schedule": { "kind": "interval", "ms": 60000 }, "prompt": "Check the report and summarize it.", "sessionId": "kou" })).await;
    assert_eq!(
        (created["ok"].as_bool(), created["created"].as_str()),
        (Some(true), Some("daily")),
        "{created}"
    );
    let listed = run_tool(&registry, json!({ "action": "list" })).await;
    assert_eq!(
        (
            listed["total"].as_u64(),
            listed["jobs"][0]["title"].as_str()
        ),
        (Some(1), Some("Daily report"))
    );
    let state_before = run_tool(&registry, json!({ "action": "get_state", "name": "daily" })).await;
    assert_eq!(
        (
            state_before["ok"].as_bool(),
            state_before["entries"].as_array().unwrap().len()
        ),
        (Some(true), 0)
    );
    let logged = run_tool(
        &registry,
        json!({ "action": "log", "name": "daily", "summary": "First check." }),
    )
    .await;
    assert_eq!(logged["ok"].as_bool(), Some(true), "{logged}");
    assert!(state_file_path(dir.path(), "daily").is_file());
    let edited = run_tool(&registry, json!({ "action": "edit", "name": "daily", "prompt": "Check the report and summarize the changes.", "schedule": { "kind": "daily", "hour": 8, "minute": 0 } })).await;
    assert_eq!(edited["ok"].as_bool(), Some(true), "{edited}");
    assert_eq!(
        run_tool(&registry, json!({ "action": "pause", "name": "daily" })).await["paused"],
        "daily"
    );
    assert_eq!(
        run_tool(&registry, json!({ "action": "resume", "name": "daily" })).await["resumed"],
        "daily"
    );
    assert_eq!(
        run_tool(&registry, json!({ "action": "delete", "name": "daily" })).await["deleted"],
        "daily"
    );
    assert!(!state_file_path(dir.path(), "daily").exists());
    assert_eq!(
        run_tool(&registry, json!({ "action": "list" })).await["total"],
        0
    );
    let notice = run_tool(&registry, json!({ "action": "create", "name": "notice", "schedule": { "kind": "once", "runAt": "2099-01-01T12:00:00Z" }, "message": "Prepared notice.", "sessionId": "kou" })).await;
    assert_eq!(notice["ok"].as_bool(), Some(true), "{notice}");
    let preview = run_tool(&registry, json!({ "action": "run", "name": "notice" })).await;
    assert_eq!(
        (preview["output"].as_str(), preview["message"].as_str()),
        (Some("Prepared notice."), Some("scheduled message preview"))
    );
    assert_eq!(
        kou::routine::routine_title_code("dreaming-morning-17-12-2026", None),
        Some("morning-briefing")
    );
    assert_eq!(
        kou::routine::routine_title_code("dreaming-urgent-17-12-2026", Some("  ")),
        Some("urgent-notice")
    );
    assert_eq!(
        kou::routine::routine_title("todo_followup", None),
        "Todo followup"
    );
    assert_eq!(
        kou::routine::routine_title("anything", Some("  My   routine ")),
        "My routine"
    );
    assert_eq!(
        kou::routine::routine_title_code("dreaming", Some("Named")),
        None
    );
}
