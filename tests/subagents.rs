// Subagents: durable sessions, start/send/list/stop, delivery and pending notices, TTL,
// restart recovery, goal review and the delegate_task tool through the policy gate.
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;
use kou::session::{LEGACY_SESSION_ID, SessionStore, TranscriptMessage, TranscriptRole};
use kou::storage::{open_db, with_db};
use kou::subagents::{
    CancelToken, DelegateRuntime, DelegateScope, DelegateTaskTool, FnReviewer, FnRunner,
    GoalReviewInput, GoalReviewer, GoalVerdict, NoticeMessage, RunPhase, SessionSpec,
    SubagentDelivery, SubagentOutcome, SubagentRun, TurnRunner, WorkerReply, WorkerRequest,
};
use kou::tools::{ActionRule, Policy, PolicyOptions, Tool, ToolError, ToolRegistry, ToolRule};
use serde_json::{Value, json};

fn runner<F>(handler: F) -> Arc<dyn TurnRunner>
where
    F: Fn(WorkerRequest, CancelToken) -> BoxFuture<'static, Result<WorkerReply, String>>
        + Send
        + Sync
        + 'static,
{
    Arc::new(FnRunner(handler))
}

fn reviewer<F>(handler: F) -> Arc<dyn GoalReviewer>
where
    F: Fn(GoalReviewInput, CancelToken) -> BoxFuture<'static, Result<GoalVerdict, String>>
        + Send
        + Sync
        + 'static,
{
    Arc::new(FnReviewer(handler))
}

fn transcript(dir: &Path, agent: &str) -> Vec<TranscriptMessage> {
    SessionStore::open(open_db(dir).unwrap())
        .load_transcript(agent)
        .unwrap()
}

fn result_json(output: &kou::tools::ToolOutput) -> Value {
    serde_json::from_str(&output.content).unwrap()
}

async fn until(mut condition: impl FnMut() -> bool) {
    for _ in 0..300 {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("condition not reached in time");
}

#[tokio::test]
async fn start_creates_a_session_and_runs_the_injected_runner() {
    let dir = tempfile::tempdir().unwrap();
    let seen: Arc<Mutex<Vec<WorkerRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_runner = seen.clone();
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(move |request, _cancel| {
            let seen = seen_runner.clone();
            Box::pin(async move {
                seen.lock().unwrap().push(request);
                Ok(WorkerReply::text("done"))
            })
        }),
    );

    let started = runtime
        .handle(
            "start",
            &json!({"prompt": "Check the logs", "context": "Use the search skill"}),
        )
        .await;
    let id = started.id.clone().expect("session id");
    assert!(
        started
            .text
            .unwrap()
            .contains(&format!("Started session {id}"))
    );
    until(|| seen.lock().unwrap().len() == 1).await;
    until(|| {
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .is_empty()
    })
    .await;

    let task = "Goal: Check the logs\n\nContext:\nUse the search skill";
    {
        let requests = seen.lock().unwrap();
        assert_eq!(requests[0].task, task);
        assert_eq!(requests[0].session.id, id);
        assert_eq!(requests[0].session.profile, None);
        assert!(
            requests[0]
                .history
                .iter()
                .any(|message| message.role == TranscriptRole::User && message.content == task)
        );
    }

    let listed = runtime.handle("list", &json!({})).await;
    let sessions = listed.sessions.unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, id);
    assert_eq!(sessions[0].state, "idle");
    assert_eq!(sessions[0].last_error, "");
    assert_eq!(sessions[0].runs, 1);

    let tail = runtime
        .handle("tail", &json!({"sessionId": id}))
        .await
        .text
        .unwrap();
    assert!(tail.contains("Check the logs"));
    assert!(tail.contains("done"));
    assert!(tail.contains("[subagent-result:"));

    let missing = runtime.handle("start", &json!({})).await;
    assert_eq!(missing.error.as_deref(), Some("prompt is required"));
    let bogus = runtime.handle("bogus", &json!({})).await;
    assert_eq!(bogus.error.as_deref(), Some("unknown action: bogus"));
}

#[tokio::test]
async fn start_enforces_the_session_cap_and_known_profiles() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(|_request, _cancel| Box::pin(async { Ok(WorkerReply::text("ok")) })),
    )
    .with_profile_names(vec!["deep".to_owned(), "flash".to_owned()]);

    let unknown = runtime
        .handle("start", &json!({"prompt": "x", "profile": "turbo"}))
        .await;
    assert!(unknown.id.is_none());
    assert_eq!(
        unknown.error.as_deref(),
        Some("unknown model profile \"turbo\". available: deep, flash")
    );
    for index in 0..10 {
        let result = runtime
            .handle("start", &json!({"prompt": format!("task {index}")}))
            .await;
        assert!(result.id.is_some());
    }
    let eleventh = runtime
        .handle("start", &json!({"prompt": "one too many"}))
        .await;
    assert!(eleventh.id.is_none());
    assert!(
        eleventh
            .error
            .unwrap()
            .contains("limit reached (10 sessions)")
    );
    runtime.drain().await;
}

#[tokio::test]
async fn send_cuts_the_run_in_flight_and_keeps_the_new_one_clean() {
    let dir = tempfile::tempdir().unwrap();
    let started_first = Arc::new(AtomicUsize::new(0));
    let cancelled_first = Arc::new(AtomicUsize::new(0));
    let started_flag = started_first.clone();
    let cancelled_flag = cancelled_first.clone();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<SubagentOutcome>();
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(move |request, cancel| {
            let started_flag = started_flag.clone();
            let cancelled_flag = cancelled_flag.clone();
            Box::pin(async move {
                if request.task == "first run" {
                    started_flag.fetch_add(1, Ordering::SeqCst);
                    cancel.cancelled().await;
                    cancelled_flag.fetch_add(1, Ordering::SeqCst);
                    return Err("superseded".to_owned());
                }
                Ok(WorkerReply::text("second done"))
            })
        }),
    )
    .with_result_handler(Arc::new(move |outcome, _at, _session| {
        let tx = tx.clone();
        Box::pin(async move { tx.send(outcome).map_err(|error| error.to_string()) })
    }));

    let started = runtime
        .handle("start", &json!({"prompt": "first run"}))
        .await;
    let id = started.id.unwrap();
    until(|| started_first.load(Ordering::SeqCst) == 1).await;
    let running = runtime.handle("list", &json!({})).await;
    assert_eq!(running.sessions.unwrap()[0].state, "running");

    let sent = runtime
        .handle("send", &json!({"sessionId": id, "prompt": "second run"}))
        .await;
    assert!(sent.text.unwrap().contains("Sent prompt"));
    let outcome = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(outcome.result, "second done");
    until(|| cancelled_first.load(Ordering::SeqCst) == 1).await;

    let listed = runtime.handle("list", &json!({})).await;
    let sessions = listed.sessions.unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].state, "idle");
    assert_eq!(sessions[0].last_error, "");
    assert!(
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn stop_cancels_the_run_and_deletes_the_session_keeping_history() {
    let dir = tempfile::tempdir().unwrap();
    let started = Arc::new(AtomicUsize::new(0));
    let outcomes = Arc::new(AtomicUsize::new(0));
    let started_runner = started.clone();
    let outcomes_handler = outcomes.clone();
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(move |_request, cancel| {
            let started_runner = started_runner.clone();
            Box::pin(async move {
                started_runner.store(1, Ordering::SeqCst);
                cancel.cancelled().await;
                Err("cancelled".to_owned())
            })
        }),
    )
    .with_result_handler(Arc::new(move |_outcome, _at, _session| {
        let outcomes_handler = outcomes_handler.clone();
        Box::pin(async move {
            outcomes_handler.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
    }));

    let session = runtime
        .handle("start", &json!({"prompt": "endless task"}))
        .await;
    let id = session.id.unwrap();
    until(|| started.load(Ordering::SeqCst) == 1).await;
    assert_eq!(runtime.active_subagents().len(), 1);

    let stopped = runtime.handle("stop", &json!({"sessionId": id})).await;
    assert!(stopped.text.unwrap().contains("deleted"));
    until(|| runtime.active_subagents().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(outcomes.load(Ordering::SeqCst), 0);
    assert!(
        runtime
            .handle("list", &json!({}))
            .await
            .sessions
            .unwrap()
            .is_empty()
    );
    assert!(
        kou::subagents::get_session(dir.path(), &id, "")
            .unwrap()
            .is_none()
    );
    assert!(
        transcript(dir.path(), &format!("session-{id}"))
            .iter()
            .any(|message| message.content.contains("endless task"))
    );
    let missing = runtime
        .handle("send", &json!({"sessionId": id, "prompt": "x"}))
        .await;
    assert_eq!(
        missing.error.as_deref(),
        Some(format!("session {id} not found").as_str())
    );
}

#[tokio::test]
async fn delivers_the_result_once_to_the_delegating_parent_and_not_the_default() {
    let dir = tempfile::tempdir().unwrap();
    let store = SessionStore::open(open_db(dir.path()).unwrap());
    let delegator = store.create_session("Kou Dev").unwrap();
    let default_id = store.default_session_id().unwrap();
    assert_ne!(delegator.id, default_id);

    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(|_request, _cancel| Box::pin(async { Ok(WorkerReply::text("site redesigned")) })),
    )
    .with_scope(DelegateScope {
        parent_session_id: Some(delegator.id.clone()),
        ..DelegateScope::default()
    });

    let started = runtime
        .handle("start", &json!({"prompt": "redo the site"}))
        .await;
    let id = started.id.unwrap();
    until(|| {
        transcript(dir.path(), &delegator.id)
            .iter()
            .any(|message| message.name.as_deref() == Some("delegate_task"))
    })
    .await;

    let parent = transcript(dir.path(), &delegator.id);
    let notices: Vec<_> = parent
        .iter()
        .filter(|message| message.name.as_deref() == Some("delegate_task"))
        .collect();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].role, TranscriptRole::Assistant);
    assert!(notices[0].content.contains("[subagent finished]"));
    assert!(
        notices[0]
            .content
            .contains(&format!("[subagent-result:{id}@"))
    );
    assert!(notices[0].content.contains("goal: redo the site"));
    assert!(notices[0].content.contains("site redesigned"));
    assert!(transcript(dir.path(), &default_id).is_empty());
    until(|| {
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .is_empty()
    })
    .await;
    assert!(
        transcript(dir.path(), &format!("session-{id}"))
            .iter()
            .any(|message| message.content.contains("[subagent-result:"))
    );
}

#[tokio::test]
async fn pending_notice_survives_a_failed_schedule_and_resumes() {
    let dir = tempfile::tempdir().unwrap();
    let store = SessionStore::open(open_db(dir.path()).unwrap());
    let delegator = store.create_session("Parent").unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let schedules: Arc<Mutex<Vec<NoticeMessage>>> = Arc::new(Mutex::new(Vec::new()));
    let attempts_schedule = attempts.clone();
    let schedules_schedule = schedules.clone();
    let delivery = Arc::new(SubagentDelivery::new(
        dir.path(),
        Arc::new(move |message: NoticeMessage| {
            let attempts_schedule = attempts_schedule.clone();
            let schedules_schedule = schedules_schedule.clone();
            Box::pin(async move {
                let attempt = attempts_schedule.fetch_add(1, Ordering::SeqCst);
                schedules_schedule.lock().unwrap().push(message);
                if attempt == 0 {
                    Err("channel unavailable".to_owned())
                } else {
                    Ok(())
                }
            })
        }),
    ));
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(|_request, _cancel| Box::pin(async { Ok(WorkerReply::text("pending result")) })),
    )
    .with_scope(DelegateScope {
        parent_session_id: Some(delegator.id.clone()),
        ..DelegateScope::default()
    })
    .with_result_handler(delivery.clone().handler());

    let started = runtime
        .handle("start", &json!({"prompt": "run in background"}))
        .await;
    let id = started.id.unwrap();
    until(|| {
        !kou::subagents::list_pending_subagent_results(dir.path(), &delegator.id)
            .unwrap()
            .is_empty()
    })
    .await;
    until(|| {
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .is_empty()
    })
    .await;
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert_eq!(
        kou::subagents::list_pending_subagent_results(dir.path(), &delegator.id)
            .unwrap()
            .len(),
        1
    );

    let delivered = delivery
        .resume_notices(std::slice::from_ref(&delegator.id))
        .await;
    assert_eq!(delivered, 1);
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    assert!(
        kou::subagents::list_pending_subagent_results(dir.path(), &delegator.id)
            .unwrap()
            .is_empty()
    );
    {
        let messages = schedules.lock().unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].session_id, delegator.id);
        assert_eq!(messages[0].id, id);
        assert!(messages[0].text.contains("[subagent notice]"));
    }
    let parent = transcript(dir.path(), &delegator.id);
    let notices: Vec<_> = parent
        .iter()
        .filter(|message| message.name.as_deref() == Some("delegate_task"))
        .collect();
    assert_eq!(notices.len(), 1);
    assert!(notices[0].content.contains("pending result"));
}

#[tokio::test]
async fn ttl_sweep_closes_idle_sessions_and_protects_pending_work() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(|_request, _cancel| Box::pin(async { Ok(WorkerReply::text("ok")) })),
    );
    assert_eq!(runtime.ttl_hours(), 8);

    kou::subagents::create_session(dir.path(), &SessionSpec::new("old", "old")).unwrap();
    let store = SessionStore::open(open_db(dir.path()).unwrap());
    store
        .append_messages(
            "session-old",
            &[TranscriptMessage::new(
                TranscriptRole::User,
                "previous task",
            )],
        )
        .unwrap();
    kou::subagents::create_session(dir.path(), &SessionSpec::new("pending", "pending")).unwrap();
    kou::subagents::save_subagent_run(
        dir.path(),
        &SubagentRun {
            version: 1,
            run_id: "run".to_owned(),
            session_id: "pending".to_owned(),
            name: "pending".to_owned(),
            owner: String::new(),
            parent_session_id: None,
            routine_owned: false,
            goal_mode: false,
            goal: "resume".to_owned(),
            task: "resume".to_owned(),
            next_prompt: None,
            phase: RunPhase::Working,
            outcome: None,
            outcome_at: None,
            task_stored: true,
        },
    )
    .unwrap();
    let old = (chrono::Utc::now() - chrono::Duration::hours(10))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    with_db(dir.path(), |db| {
        db.execute("UPDATE agent_sessions SET last_used_at = ?1", [&old])?;
        Ok(())
    })
    .unwrap();
    kou::subagents::create_session(dir.path(), &SessionSpec::new("fresh", "fresh")).unwrap();

    let expired = runtime.sweep_expired().unwrap();
    assert_eq!(expired, vec!["old".to_owned()]);
    assert_eq!(kou::subagents::count_sessions(dir.path()).unwrap(), 2);
    assert!(
        kou::subagents::get_session(dir.path(), "old", "")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        kou::subagents::get_session(dir.path(), "fresh", "")
            .unwrap()
            .unwrap()
            .id,
        "fresh"
    );
    assert_eq!(
        kou::subagents::get_session(dir.path(), "pending", "")
            .unwrap()
            .unwrap()
            .id,
        "pending"
    );
    assert_eq!(
        transcript(dir.path(), "session-old")[0].content,
        "previous task"
    );
    assert_eq!(
        kou::subagents::list_subagent_runs(dir.path()).unwrap()[0].session_id,
        "pending"
    );
    assert!(runtime.sweep_expired().unwrap().is_empty());
}

#[tokio::test]
async fn restart_resumes_in_flight_work_and_retries_failed_delivery_once() {
    let dir = tempfile::tempdir().unwrap();
    let store = SessionStore::open(open_db(dir.path()).unwrap());
    let parent = store.create_session("Parent").unwrap();
    kou::subagents::create_session(dir.path(), &SessionSpec::new("child-1", "worker")).unwrap();
    store
        .append_messages(
            "session-child-1",
            &[TranscriptMessage::new(TranscriptRole::User, "task")],
        )
        .unwrap();
    kou::subagents::save_subagent_run(
        dir.path(),
        &SubagentRun {
            version: 1,
            run_id: "run-1".to_owned(),
            session_id: "child-1".to_owned(),
            name: "worker".to_owned(),
            owner: String::new(),
            parent_session_id: Some(parent.id.clone()),
            routine_owned: false,
            goal_mode: false,
            goal: "task".to_owned(),
            task: "task".to_owned(),
            next_prompt: None,
            phase: RunPhase::Working,
            outcome: None,
            outcome_at: None,
            task_stored: false,
        },
    )
    .unwrap();

    let calls = Arc::new(AtomicUsize::new(0));
    let calls_runner = calls.clone();
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(move |request, _cancel| {
            let calls_runner = calls_runner.clone();
            Box::pin(async move {
                calls_runner.fetch_add(1, Ordering::SeqCst);
                assert!(request.resuming);
                Ok(WorkerReply::text("resumed report"))
            })
        }),
    );
    assert_eq!(runtime.resume_runs(|_| true).unwrap(), 1);
    until(|| {
        transcript(dir.path(), &parent.id)
            .iter()
            .any(|message| message.content.contains("resumed report"))
    })
    .await;
    until(|| {
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .is_empty()
    })
    .await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let child = transcript(dir.path(), "session-child-1");
    assert_eq!(
        child
            .iter()
            .filter(|message| message.role == TranscriptRole::User && message.content == "task")
            .count(),
        1
    );
    assert_eq!(runtime.resume_runs(|_| true).unwrap(), 0);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    kou::subagents::create_session(dir.path(), &SessionSpec::new("child-2", "worker")).unwrap();
    kou::subagents::save_subagent_run(
        dir.path(),
        &SubagentRun {
            version: 1,
            run_id: "run-2".to_owned(),
            session_id: "child-2".to_owned(),
            name: "worker".to_owned(),
            owner: String::new(),
            parent_session_id: Some(parent.id.clone()),
            routine_owned: false,
            goal_mode: false,
            goal: "deliver".to_owned(),
            task: "deliver".to_owned(),
            next_prompt: None,
            phase: RunPhase::Delivering,
            outcome: Some(SubagentOutcome {
                id: "child-2".to_owned(),
                goal: "deliver".to_owned(),
                ok: true,
                result: "ready".to_owned(),
            }),
            outcome_at: Some("2026-01-02T03:04:05.000Z".to_owned()),
            task_stored: true,
        },
    )
    .unwrap();

    let handler_calls = Arc::new(AtomicUsize::new(0));
    let handler_flag = handler_calls.clone();
    let failing = DelegateRuntime::new(
        dir.path(),
        runner(|_request, _cancel| Box::pin(async { Ok(WorkerReply::text("must not run")) })),
    )
    .with_result_handler(Arc::new(move |_outcome, _at, _session| {
        let handler_flag = handler_flag.clone();
        Box::pin(async move {
            handler_flag.fetch_add(1, Ordering::SeqCst);
            Err("write failed".to_owned())
        })
    }));
    assert_eq!(failing.resume_runs(|_| true).unwrap(), 1);
    until(|| handler_calls.load(Ordering::SeqCst) == 1).await;
    until(|| failing.active_subagents().is_empty()).await;
    assert_eq!(
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .len(),
        1
    );

    let recovering = DelegateRuntime::new(
        dir.path(),
        runner(|_request, _cancel| Box::pin(async { Ok(WorkerReply::text("must not run")) })),
    );
    assert_eq!(recovering.resume_runs(|_| true).unwrap(), 1);
    until(|| {
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .is_empty()
    })
    .await;
    let notices: Vec<_> = transcript(dir.path(), &parent.id)
        .into_iter()
        .filter(|message| {
            message.name.as_deref() == Some("delegate_task") && message.content.contains("ready")
        })
        .collect();
    assert_eq!(notices.len(), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(runtime.resume_runs(|_| true).unwrap(), 0);
}

#[tokio::test]
async fn restart_resumes_a_goal_from_review_without_rerunning_the_worker() {
    let dir = tempfile::tempdir().unwrap();
    kou::subagents::create_session(
        dir.path(),
        &SessionSpec::new("goal-1", "goal").with_goal("build it"),
    )
    .unwrap();
    kou::subagents::save_subagent_run(
        dir.path(),
        &SubagentRun {
            version: 1,
            run_id: "run-g".to_owned(),
            session_id: "goal-1".to_owned(),
            name: "goal".to_owned(),
            owner: String::new(),
            parent_session_id: None,
            routine_owned: false,
            goal_mode: true,
            goal: "build it".to_owned(),
            task: "build it".to_owned(),
            next_prompt: Some("build it".to_owned()),
            phase: RunPhase::Review,
            outcome: Some(SubagentOutcome {
                id: "goal-1".to_owned(),
                goal: "build it".to_owned(),
                ok: true,
                result: "partial".to_owned(),
            }),
            outcome_at: Some("2026-01-02T03:04:05.000Z".to_owned()),
            task_stored: true,
        },
    )
    .unwrap();

    let workers = Arc::new(AtomicUsize::new(0));
    let workers_runner = workers.clone();
    let reviews: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let reviews_reviewer = reviews.clone();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(String, String)>();
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(move |_request, _cancel| {
            let workers_runner = workers_runner.clone();
            Box::pin(async move {
                workers_runner.fetch_add(1, Ordering::SeqCst);
                Ok(WorkerReply::text("must not run"))
            })
        }),
    )
    .with_reviewer(reviewer(move |input: GoalReviewInput, _cancel| {
        let reviews_reviewer = reviews_reviewer.clone();
        Box::pin(async move {
            reviews_reviewer.lock().unwrap().push(input.answer);
            Ok(GoalVerdict::Completed)
        })
    }))
    .with_result_handler(Arc::new(move |outcome, at, _session| {
        let tx = tx.clone();
        Box::pin(async move {
            tx.send((outcome.result, at))
                .map_err(|error| error.to_string())
        })
    }));

    assert_eq!(runtime.resume_runs(|_| true).unwrap(), 1);
    let (result, at) = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(workers.load(Ordering::SeqCst), 0);
    assert_eq!(result, "partial");
    assert_eq!(at, "2026-01-02T03:04:05.000Z");
    assert_eq!(*reviews.lock().unwrap(), vec!["partial".to_owned()]);
    until(|| {
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .is_empty()
    })
    .await;
}

#[tokio::test]
async fn goal_sessions_loop_with_reviewer_feedback_until_completed() {
    let dir = tempfile::tempdir().unwrap();
    let prompts: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let reviews: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let prompts_runner = prompts.clone();
    let reviews_reviewer = reviews.clone();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<SubagentOutcome>();
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(move |request, _cancel| {
            let prompts_runner = prompts_runner.clone();
            Box::pin(async move {
                let count = {
                    let mut list = prompts_runner.lock().unwrap();
                    list.push(request.task);
                    list.len()
                };
                Ok(WorkerReply::text(if count == 1 {
                    "partial"
                } else {
                    "complete"
                }))
            })
        }),
    )
    .with_reviewer(reviewer(move |input: GoalReviewInput, _cancel| {
        let reviews_reviewer = reviews_reviewer.clone();
        Box::pin(async move {
            let count = {
                let mut list = reviews_reviewer.lock().unwrap();
                list.push((input.goal, input.answer));
                list.len()
            };
            if count == 1 {
                Ok(GoalVerdict::Incomplete {
                    feedback: "finish the remaining step".to_owned(),
                })
            } else {
                Ok(GoalVerdict::Completed)
            }
        })
    }))
    .with_result_handler(Arc::new(move |outcome, _at, _session| {
        let tx = tx.clone();
        Box::pin(async move { tx.send(outcome).map_err(|error| error.to_string()) })
    }));

    let started = runtime
        .handle(
            "start",
            &json!({"prompt": "build the report", "goal": true}),
        )
        .await;
    let id = started.id.unwrap();
    let outcome = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        outcome,
        SubagentOutcome {
            id: id.clone(),
            goal: "build the report".to_owned(),
            ok: true,
            result: "complete".to_owned(),
        }
    );
    assert_eq!(
        *prompts.lock().unwrap(),
        vec![
            "build the report".to_owned(),
            "finish the remaining step".to_owned()
        ]
    );
    assert_eq!(
        *reviews.lock().unwrap(),
        vec![
            ("build the report".to_owned(), "partial".to_owned()),
            ("build the report".to_owned(), "complete".to_owned()),
        ]
    );
    let listed = runtime.handle("list", &json!({})).await;
    assert_eq!(listed.sessions.unwrap()[0].goal, "build the report");
    let tail = runtime
        .handle("tail", &json!({"sessionId": id}))
        .await
        .text
        .unwrap();
    assert!(tail.contains("finish the remaining step"));
    until(|| {
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .is_empty()
    })
    .await;
}

#[tokio::test]
async fn goal_aborted_by_reviewer_ends_as_failed_outcome() {
    let dir = tempfile::tempdir().unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<SubagentOutcome>();
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(|_request, _cancel| Box::pin(async { Ok(WorkerReply::text("I stopped")) })),
    )
    .with_reviewer(reviewer(|_input: GoalReviewInput, _cancel| {
        Box::pin(async {
            Ok(GoalVerdict::Aborted {
                feedback: "needs a paid domain".to_owned(),
            })
        })
    }))
    .with_result_handler(Arc::new(move |outcome, _at, _session| {
        let tx = tx.clone();
        Box::pin(async move { tx.send(outcome).map_err(|error| error.to_string()) })
    }));

    let started = runtime
        .handle("start", &json!({"prompt": "build the site", "goal": true}))
        .await;
    let outcome = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(outcome.id, started.id.unwrap());
    assert!(!outcome.ok);
    assert!(
        outcome
            .result
            .contains("Goal aborted by the reviewer: needs a paid domain")
    );
}

#[tokio::test]
async fn delegate_task_runs_through_the_tool_registry_and_honors_policy() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = DelegateRuntime::new(
        dir.path(),
        runner(|_request, _cancel| Box::pin(async { Ok(WorkerReply::text("via tool")) })),
    );
    let tool = Arc::new(DelegateTaskTool::new(runtime.clone()));
    assert_eq!(tool.name(), "delegate_task");
    assert!(tool.description().contains("Manages subagent sessions"));
    assert_eq!(
        tool.parameters()["properties"]["action"]["enum"],
        json!(["start", "send", "tail", "list", "finish"])
    );
    let mut registry = ToolRegistry::new();
    registry.register(tool).unwrap();
    let auto = Policy::default();
    let output = registry
        .run(
            &auto,
            None,
            "delegate_task",
            json!({"action": "start", "prompt": "via tool"}),
        )
        .await
        .unwrap();
    let started = result_json(&output);
    let id = started["id"].as_str().unwrap().to_owned();
    assert!(
        started["text"]
            .as_str()
            .unwrap()
            .contains("Started session")
    );
    until(|| {
        transcript(dir.path(), LEGACY_SESSION_ID)
            .iter()
            .any(|message| message.name.as_deref() == Some("delegate_task"))
    })
    .await;
    until(|| {
        kou::subagents::list_subagent_runs(dir.path())
            .unwrap()
            .is_empty()
    })
    .await;

    let rules = BTreeMap::from([(
        "delegate_task".to_owned(),
        ToolRule::Actions(BTreeMap::from([("start".to_owned(), ActionRule::Deny)])),
    )]);
    let policy = Policy::new(PolicyOptions {
        tool_rules: rules,
        ..PolicyOptions::default()
    });
    let denied = registry
        .run(
            &policy,
            None,
            "delegate_task",
            json!({"action": "start", "prompt": "blocked"}),
        )
        .await
        .unwrap_err();
    assert!(matches!(denied, ToolError::Denied(_)));
    let listed = registry
        .run(&policy, None, "delegate_task", json!({"action": "list"}))
        .await
        .unwrap();
    let listed = result_json(&listed);
    let sessions = listed["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["id"].as_str(), Some(id.as_str()));
}
