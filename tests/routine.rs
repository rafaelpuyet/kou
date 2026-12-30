// Routines: cron timing and schedules, persisted compatibility with the legacy store,
// management operations, tick locking with an injected runner, and corrupt/legacy recovery.
use std::fs;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Datelike, Duration, Local, TimeZone};
use kou::routine::{
    CronExpression, DREAMING_PROMPT, JobOutcome, RoutineJob, RoutineJobDef, RoutineJobPatch,
    RoutineRunner, RoutineScheduler, Schedule, acquire_tick_lock, create_routine_job,
    default_dreaming_record, describe_schedule, ensure_internal_routine_jobs, load_routine_jobs,
    log_state, next_run_at, next_run_for, pause_routine_job, previous_run_at, read_executions,
    remove_routine_job, resume_routine_job, routine_jobs_file, save_routine_jobs,
    seed_default_routine_jobs, state_file_path, update_routine_job,
};
use serde_json::Value;
use tempfile::TempDir;

fn at(y: i32, mo: u32, d: u32, h: u32, mi: u32, s: u32) -> DateTime<Local> {
    Local
        .with_ymd_and_hms(y, mo, d, h, mi, s)
        .single()
        .expect("valid local time")
}

fn iso(dt: DateTime<Local>) -> String {
    dt.with_timezone(&chrono::Utc)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn def(name: &str, schedule: Schedule, prompt: &str) -> RoutineJobDef {
    RoutineJobDef {
        name: name.into(),
        schedule: Some(schedule),
        prompt: prompt.into(),
        session_id: Some("chat".into()),
        ..Default::default()
    }
}

fn write_jobs(dir: &std::path::Path, raw: &str) {
    fs::create_dir_all(dir.join("cron")).unwrap();
    fs::write(routine_jobs_file(dir), raw).unwrap();
}

#[test]
fn cron_and_schedules_compute_runs_and_reject_malformed_expressions() {
    let monday = at(2026, 1, 5, 10, 7, 30);
    let every15 = CronExpression::parse("*/15 * * * *").unwrap();
    assert_eq!(
        every15.next_after(&monday).unwrap(),
        at(2026, 1, 5, 10, 15, 0)
    );
    assert_eq!(
        every15.previous_before(&monday).unwrap(),
        at(2026, 1, 5, 10, 0, 0)
    );
    assert_eq!(
        every15.next_after(&at(2026, 1, 5, 10, 15, 0)).unwrap(),
        at(2026, 1, 5, 10, 30, 0)
    );

    let daily = CronExpression::parse("30 2 * * *").unwrap();
    assert!(daily.matches(&at(2026, 1, 5, 2, 30, 45)));
    assert!(!daily.matches(&at(2026, 1, 5, 2, 31, 0)));
    let or_rule = CronExpression::parse("0 0 13 * 5").unwrap();
    assert!(or_rule.matches(&at(2026, 1, 9, 0, 0, 0)));
    assert!(or_rule.matches(&at(2026, 1, 13, 0, 0, 0)));
    assert!(!or_rule.matches(&at(2026, 1, 14, 0, 0, 0)));

    let list = CronExpression::parse("5,35 1-3 * * *").unwrap();
    assert_eq!(
        list.next_after(&at(2026, 1, 5, 1, 0, 0)).unwrap(),
        at(2026, 1, 5, 1, 5, 0)
    );
    assert_eq!(
        list.next_after(&at(2026, 1, 5, 1, 5, 0)).unwrap(),
        at(2026, 1, 5, 1, 35, 0)
    );
    assert_eq!(
        list.next_after(&at(2026, 1, 5, 1, 35, 0)).unwrap(),
        at(2026, 1, 5, 2, 5, 0)
    );
    let stepped = CronExpression::parse("5/20 * * * *").unwrap();
    assert_eq!(
        stepped.next_after(&at(2026, 1, 5, 10, 0, 0)).unwrap(),
        at(2026, 1, 5, 10, 5, 0)
    );
    assert_eq!(
        stepped.next_after(&at(2026, 1, 5, 10, 5, 0)).unwrap(),
        at(2026, 1, 5, 10, 25, 0)
    );
    assert_eq!(
        stepped.next_after(&at(2026, 1, 5, 10, 25, 0)).unwrap(),
        at(2026, 1, 5, 10, 45, 0)
    );
    assert_eq!(
        stepped.next_after(&at(2026, 1, 5, 10, 45, 0)).unwrap(),
        at(2026, 1, 5, 11, 5, 0)
    );

    let leap = CronExpression::parse("0 0 29 2 *").unwrap();
    let next_leap = leap.next_after(&at(2026, 1, 1, 0, 0, 0)).unwrap();
    assert_eq!(
        (next_leap.year(), next_leap.month(), next_leap.day()),
        (2028, 2, 29)
    );
    assert!(
        CronExpression::parse("0 0 31 2 *")
            .unwrap()
            .next_after(&at(2026, 1, 1, 0, 0, 0))
            .is_err()
    );
    assert!(
        CronExpression::parse("* * * * 7")
            .unwrap()
            .matches(&at(2026, 1, 4, 12, 0, 0))
    );

    for invalid in [
        "",
        "bad",
        "* * * *",
        "* * * * * *",
        "60 * * * *",
        "* 24 * * *",
        "* * 0 * *",
        "* * * 13 *",
        "* * * * 8",
        "*/0 * * * *",
        "5-2 * * * *",
        "1,,2 * * * *",
        "-1 * * * *",
    ] {
        assert!(CronExpression::parse(invalid).is_err(), "{invalid}");
    }
    assert!(
        CronExpression::parse("bad")
            .unwrap_err()
            .to_string()
            .contains("5 fields")
    );

    let check = |schedule: Schedule,
                 now: DateTime<Local>,
                 next: Option<DateTime<Local>>,
                 prev: Option<DateTime<Local>>| {
        assert_eq!(next_run_at(&schedule, now).unwrap(), next);
        assert_eq!(previous_run_at(&schedule, now).unwrap(), prev);
    };
    check(
        Schedule::Hourly { minute: 15 },
        monday,
        Some(at(2026, 1, 5, 10, 15, 0)),
        Some(at(2026, 1, 5, 9, 15, 0)),
    );
    check(
        Schedule::Daily {
            hour: 2,
            minute: 30,
        },
        monday,
        Some(at(2026, 1, 6, 2, 30, 0)),
        Some(at(2026, 1, 5, 2, 30, 0)),
    );
    check(
        Schedule::Weekly {
            day_of_week: 1,
            hour: 9,
            minute: 0,
        },
        monday,
        Some(at(2026, 1, 12, 9, 0, 0)),
        Some(at(2026, 1, 5, 9, 0, 0)),
    );
    check(
        Schedule::Cron {
            expr: "*/15 * * * *".into(),
        },
        monday,
        Some(at(2026, 1, 5, 10, 15, 0)),
        Some(at(2026, 1, 5, 10, 0, 0)),
    );

    let once_at = at(2026, 6, 1, 9, 0, 0);
    let once = Schedule::Once {
        run_at: once_at.to_rfc3339(),
    };
    check(once, monday, Some(once_at), Some(once_at));
    assert_eq!(
        next_run_at(&Schedule::Interval { ms: 60_000 }, monday).unwrap(),
        Some(monday + Duration::milliseconds(60_000))
    );
    assert_eq!(next_run_at(&Schedule::Events, monday).unwrap(), None);
    let bad_once = next_run_at(
        &Schedule::Once {
            run_at: "not-a-date".into(),
        },
        monday,
    )
    .unwrap_err();
    assert_eq!(bad_once.to_string(), "once runAt must be an ISO timestamp");
    assert_eq!(
        describe_schedule(&Schedule::Daily {
            hour: 8,
            minute: 30
        }),
        "every day 08:30"
    );
    assert_eq!(
        describe_schedule(&Schedule::Interval { ms: 3_600_000 }),
        "every 1 h"
    );
}

#[test]
fn store_persists_ts_compatible_records_and_reloads_legacy_files() {
    let dir = TempDir::new().unwrap();
    let created = create_routine_job(
        dir.path(),
        RoutineJobDef {
            name: "collect".into(),
            title: Some("Collect".into()),
            schedule: Some(Schedule::Cron {
                expr: "*/15 * * * *".into(),
            }),
            prompt: "Collect the report.".into(),
            skills: Some(vec!["ops".into()]),
            session_id: Some("chat-1".into()),
            profile: Some("work".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let path = routine_jobs_file(dir.path());
    assert_eq!(path, dir.path().join("cron").join("jobs.json"));
    let raw = fs::read_to_string(&path).unwrap();
    assert!(raw.ends_with('\n'));
    let stored: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(stored[0]["name"], "collect");
    assert_eq!(stored[0]["schedule"]["kind"], "cron");
    assert_eq!(stored[0]["profile"], "work");
    assert_eq!(stored[0]["paused"], false);
    assert!(stored[0]["createdAt"].as_str().is_some());
    assert!(stored[0].get("modelProfile").is_none());
    assert_eq!(load_routine_jobs(dir.path()).unwrap(), vec![created]);

    write_jobs(
        dir.path(),
        r#"[
      {"name":"legacy","title":"  Legacy  ","schedule":{"kind":"daily","hour":8,"minute":0},"prompt":"Run legacy.","paused":true,"workdir":"../outside","profile":"bad profile!","stateMaxEntries":999.0,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-02T00:00:00.000Z"},
      {"name":"once","schedule":{"kind":"once","runAt":"2099-01-01T12:00:00Z"},"prompt":"Once."},
      {"name":"dreaming","schedule":{"kind":"daily","hour":4,"minute":0},"prompt":"Old dream.","system":true,"paused":true},
      {"name":"journal-close","schedule":{"kind":"weekly","dayOfWeek":2,"hour":1,"minute":2},"prompt":"","system":true,"internal":true,"paused":true},
      {"name":"events","schedule":{"kind":"events"},"prompt":"Read events.","sessionId":"chat-1","notifications":{"scriptPath":"collect.mjs","intervalMs":60000,"prompt":" Classify events. ","target":"isolated"},"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"},
      {"name":"legacy","schedule":{"kind":"daily","hour":9,"minute":0},"prompt":"Duplicate."},
      {"name":"broken","prompt":"No schedule."},
      "junk",
      {"name":"no-payload","schedule":{"kind":"daily","hour":1,"minute":0}},
      {"name":"bad-cron","schedule":{"kind":"cron","expr":"bad"},"prompt":"Bad."}
    ]"#,
    );
    let loaded = load_routine_jobs(dir.path()).unwrap();
    let names: Vec<&str> = loaded.iter().map(|job| job.name.as_str()).collect();
    assert_eq!(
        names,
        ["legacy", "once", "dreaming", "journal-close", "events"]
    );
    let legacy_job = &loaded[0];
    assert_eq!(legacy_job.title.as_deref(), Some("Legacy"));
    assert_eq!(legacy_job.schedule, Schedule::Daily { hour: 8, minute: 0 });
    assert!(legacy_job.paused);
    assert_eq!(legacy_job.profile, None);
    assert_eq!(legacy_job.state_max_entries, Some(20));
    assert_eq!(legacy_job.created_at, "2026-01-01T00:00:00.000Z");
    assert!(
        serde_json::to_value(legacy_job)
            .unwrap()
            .get("workdir")
            .is_none()
    );
    assert_eq!(loaded[1].created_at, "1970-01-01T00:00:00.000Z");
    assert_eq!(
        loaded[2].schedule,
        Schedule::Daily {
            hour: 3,
            minute: 50
        }
    );
    assert_eq!(loaded[2].prompt, DREAMING_PROMPT);
    assert!(!loaded[2].paused && loaded[2].is_system());
    assert_eq!(
        loaded[3].schedule,
        Schedule::Daily {
            hour: 3,
            minute: 50
        }
    );
    assert!(loaded[3].is_system() && loaded[3].is_internal());
    assert_eq!(loaded[3].prompt, "");
    assert_eq!(
        loaded[4].notifications.as_ref().unwrap().prompt,
        "Classify events."
    );
    assert_eq!(loaded[4].session_id.as_deref(), Some("chat-1"));

    write_jobs(
        dir.path(),
        r#"{
      "a":{"name":"map-a","schedule":{"kind":"hourly","minute":5},"prompt":"Map A."},
      "b":{"name":"map-b","schedule":{"kind":"hourly","minute":6},"prompt":"Map B."}
    }"#,
    );
    let mapped = load_routine_jobs(dir.path()).unwrap();
    let map_names: Vec<&str> = mapped.iter().map(|job| job.name.as_str()).collect();
    assert_eq!(map_names, ["map-a", "map-b"]);
    assert!(mapped.iter().all(|job| !job.created_at.is_empty()));
    save_routine_jobs(dir.path(), &mapped).unwrap();
    assert_eq!(load_routine_jobs(dir.path()).unwrap(), mapped);

    let missing = TempDir::new().unwrap();
    assert!(load_routine_jobs(missing.path()).unwrap().is_empty());
    assert_eq!(
        fs::read_to_string(routine_jobs_file(missing.path())).unwrap(),
        "[]\n"
    );
    let seed_dir = TempDir::new().unwrap();
    assert!(seed_default_routine_jobs(seed_dir.path()).unwrap());
    assert!(!seed_default_routine_jobs(seed_dir.path()).unwrap());
    let seeded = load_routine_jobs(seed_dir.path()).unwrap();
    assert_eq!(seeded.len(), 2);
    assert!(seeded.iter().all(RoutineJob::is_system));
}

#[test]
fn managing_routines_creates_updates_pauses_resumes_and_deletes() {
    let dir = TempDir::new().unwrap();
    let created = create_routine_job(
        dir.path(),
        RoutineJobDef {
            title: Some("Daily".into()),
            ..def("daily", Schedule::Daily { hour: 8, minute: 0 }, "Do work.")
        },
    )
    .unwrap();
    assert!(!created.paused);
    let duplicate = create_routine_job(
        dir.path(),
        def("daily", Schedule::Hourly { minute: 1 }, "Duplicate."),
    );
    assert!(
        duplicate
            .unwrap_err()
            .to_string()
            .contains("already exists")
    );
    assert!(
        create_routine_job(
            dir.path(),
            def("empty", Schedule::Hourly { minute: 1 }, "  ")
        )
        .is_err()
    );
    let bad_name = create_routine_job(
        dir.path(),
        def("bad name", Schedule::Hourly { minute: 1 }, "Valid prompt."),
    );
    assert!(bad_name.unwrap_err().to_string().contains("invalid name"));

    let updated = update_routine_job(
        dir.path(),
        "daily",
        RoutineJobPatch {
            title: Some("Updated".into()),
            prompt: Some("New prompt.".into()),
            schedule: Some(Schedule::Hourly { minute: 30 }),
            profile: Some(Some("work".into())),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(updated.title.as_deref(), Some("Updated"));
    assert_eq!(updated.prompt, "New prompt.");
    assert_eq!(updated.profile.as_deref(), Some("work"));
    assert!(
        update_routine_job(
            dir.path(),
            "daily",
            RoutineJobPatch {
                profile: Some(Some("bad profile!".into())),
                ..Default::default()
            }
        )
        .is_err()
    );
    let from = at(2026, 1, 5, 10, 7, 30);
    assert_eq!(
        next_run_for(dir.path(), "daily", from).unwrap(),
        Some(at(2026, 1, 5, 10, 30, 0))
    );
    assert!(pause_routine_job(dir.path(), "daily").unwrap().paused);
    assert_eq!(next_run_for(dir.path(), "daily", from).unwrap(), None);
    assert!(!resume_routine_job(dir.path(), "daily").unwrap().paused);
    assert!(next_run_for(dir.path(), "daily", from).unwrap().is_some());

    log_state(
        dir.path(),
        "daily",
        "Saved note",
        None,
        Some("2026-01-05T10:00:00.000Z"),
        Some("success"),
    )
    .unwrap();
    assert!(state_file_path(dir.path(), "daily").exists());
    assert!(remove_routine_job(dir.path(), "daily").unwrap());
    assert!(!state_file_path(dir.path(), "daily").exists());
    assert!(!remove_routine_job(dir.path(), "daily").unwrap());

    let now = "2026-01-01T00:00:00.000Z";
    save_routine_jobs(dir.path(), &[default_dreaming_record(now)]).unwrap();
    assert!(pause_routine_job(dir.path(), "dreaming").is_err());
    assert!(
        update_routine_job(
            dir.path(),
            "dreaming",
            RoutineJobPatch {
                prompt: Some("Hijack.".into()),
                ..Default::default()
            }
        )
        .is_err()
    );
    assert!(remove_routine_job(dir.path(), "dreaming").is_err());
    assert_eq!(
        load_routine_jobs(dir.path()).unwrap(),
        vec![default_dreaming_record(now)]
    );
}

#[tokio::test]
async fn tick_runs_only_due_jobs_respects_lock_and_records_results() {
    let dir = TempDir::new().unwrap();
    let now = Local::now();
    let due_at = now - Duration::minutes(1);
    let future_at = now + Duration::hours(2);
    for (name, run_at, prompt) in [
        ("due", due_at, "Due."),
        ("broken", now - Duration::seconds(30), "Broken."),
        ("future", future_at, "Future."),
        ("paused", due_at, "Paused."),
    ] {
        create_routine_job(
            dir.path(),
            RoutineJobDef {
                session_id: Some("chat-1".into()),
                ..def(
                    name,
                    Schedule::Once {
                        run_at: iso(run_at),
                    },
                    prompt,
                )
            },
        )
        .unwrap();
    }
    pause_routine_job(dir.path(), "paused").unwrap();

    let calls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let lock_probe: Arc<Mutex<Option<bool>>> = Arc::new(Mutex::new(None));
    let (runner_calls, runner_probe, runner_dir) =
        (calls.clone(), lock_probe.clone(), dir.path().to_path_buf());
    let runner: Arc<dyn RoutineRunner> = Arc::new(move |job: RoutineJob, _scheduled| {
        let (calls, probe, runner_dir) = (
            runner_calls.clone(),
            runner_probe.clone(),
            runner_dir.clone(),
        );
        async move {
            calls.lock().unwrap().push(job.name.clone());
            if job.name == "due" {
                let lock = acquire_tick_lock(&runner_dir, 60_000).unwrap();
                *probe.lock().unwrap() = Some(lock.is_some());
                drop(lock);
                JobOutcome::delivered("Due done.")
            } else if job.name == "broken" {
                JobOutcome::runtime_error("boom")
            } else {
                JobOutcome::success()
            }
        }
    });
    let mut scheduler = RoutineScheduler::new(dir.path(), runner);
    let records = load_routine_jobs(dir.path()).unwrap();
    scheduler.sync_at(&records, now);
    scheduler.start_at(now);

    let held = acquire_tick_lock(dir.path(), 60_000)
        .unwrap()
        .expect("lock available");
    assert!(acquire_tick_lock(dir.path(), 60_000).unwrap().is_none());
    let locked = scheduler.tick_at(now).await.unwrap();
    assert!(locked.locked);
    assert!(calls.lock().unwrap().is_empty());
    held.release();

    let report = scheduler.tick_at(now).await.unwrap();
    assert!(!report.locked);
    let mut called = calls.lock().unwrap().clone();
    called.sort();
    assert_eq!(called, ["broken", "due"]);
    assert_eq!(*lock_probe.lock().unwrap(), Some(true));
    assert_eq!(report.outcomes.len(), 2);
    let due_outcome = report
        .outcomes
        .iter()
        .find(|outcome| outcome.name == "due")
        .unwrap();
    assert!(due_outcome.ok);
    assert_eq!(due_outcome.result.as_deref(), Some("delivered"));
    assert_eq!(due_outcome.summary.as_deref(), Some("Due done."));
    let broken_outcome = report
        .outcomes
        .iter()
        .find(|outcome| outcome.name == "broken")
        .unwrap();
    assert!(!broken_outcome.ok);
    assert_eq!(broken_outcome.failure_kind.as_deref(), Some("runtime"));
    assert_eq!(broken_outcome.error.as_deref(), Some("boom"));

    let remaining: Vec<String> = load_routine_jobs(dir.path())
        .unwrap()
        .into_iter()
        .map(|job| job.name)
        .collect();
    assert_eq!(remaining, ["broken", "future", "paused"]);
    let executions = read_executions(dir.path(), 10, None, 0).unwrap();
    assert_eq!(executions.len(), 2);
    let due_exec = executions.iter().find(|run| run.job == "due").unwrap();
    assert!(due_exec.ok);
    assert_eq!(due_exec.result.as_deref(), Some("delivered"));
    assert_eq!(due_exec.summary.as_deref(), Some("Due done."));
    assert_eq!(due_exec.session_id.as_deref(), Some("chat-1"));
    assert!(due_exec.scheduled_at.is_some());
    let broken_exec = executions.iter().find(|run| run.job == "broken").unwrap();
    assert!(!broken_exec.ok);
    assert_eq!(broken_exec.failure_kind.as_deref(), Some("runtime"));
    assert_eq!(broken_exec.error.as_deref(), Some("boom"));

    let again = scheduler.tick_at(now).await.unwrap();
    assert!(again.outcomes.is_empty());
    assert_eq!(calls.lock().unwrap().len(), 2);
}

#[test]
fn corrupt_and_legacy_jobs_files_are_handled_and_migration_keeps_backup() {
    let dir = TempDir::new().unwrap();
    let path = routine_jobs_file(dir.path());
    write_jobs(dir.path(), "{");
    assert!(
        load_routine_jobs(dir.path())
            .unwrap_err()
            .to_string()
            .contains("jobs.json corrupted: invalid JSON")
    );
    write_jobs(dir.path(), "\"nope\"");
    assert!(
        load_routine_jobs(dir.path())
            .unwrap_err()
            .to_string()
            .contains("jobs.json corrupted: expected array or map")
    );

    let raw = r#"[
      {"name":"dreaming","schedule":{"kind":"daily","hour":4,"minute":0},"prompt":"Old.","system":true,"paused":true,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"},
      {"name":"user","schedule":{"kind":"daily","hour":9,"minute":0},"prompt":"User job.","paused":true,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}
    ]"#
    .to_owned();
    fs::write(&path, &raw).unwrap();
    let loaded = load_routine_jobs(dir.path()).unwrap();
    let dreaming = loaded.iter().find(|job| job.name == "dreaming").unwrap();
    assert!(!dreaming.paused);
    assert_eq!(
        dreaming.schedule,
        Schedule::Daily {
            hour: 3,
            minute: 50
        }
    );
    assert_eq!(dreaming.prompt, DREAMING_PROMPT);

    let added = ensure_internal_routine_jobs(dir.path()).unwrap();
    assert_eq!(added, ["journal-close"]);
    let backup = dir.path().join("cron").join("jobs.json.bak");
    assert_eq!(fs::read_to_string(backup).unwrap(), raw);
    let restored = load_routine_jobs(dir.path()).unwrap();
    assert_eq!(restored.len(), 3);
    let dreaming = restored.iter().find(|job| job.name == "dreaming").unwrap();
    assert!(!dreaming.paused);
    assert_eq!(
        dreaming.schedule,
        Schedule::Daily {
            hour: 3,
            minute: 50
        }
    );
    assert_eq!(dreaming.prompt, DREAMING_PROMPT);
    assert!(
        restored
            .iter()
            .find(|job| job.name == "user")
            .unwrap()
            .paused
    );
    let journal = restored
        .iter()
        .find(|job| job.name == "journal-close")
        .unwrap();
    assert!(journal.is_system() && journal.is_internal());
    assert_eq!(
        journal.schedule,
        Schedule::Daily {
            hour: 3,
            minute: 50
        }
    );
    assert_eq!(journal.prompt, "");
    assert!(ensure_internal_routine_jobs(dir.path()).unwrap().is_empty());
}

#[tokio::test]
async fn a_long_routine_does_not_hold_the_others() {
    let dir = TempDir::new().unwrap();
    let now = Local::now();
    for name in ["first", "second"] {
        create_routine_job(
            dir.path(),
            RoutineJobDef {
                name: name.into(),
                schedule: Some(Schedule::Interval { ms: 60_000 }),
                prompt: "Work.".into(),
                ..RoutineJobDef::default()
            },
        )
        .unwrap();
    }
    let both = Arc::new(tokio::sync::Barrier::new(2));
    let runner: Arc<dyn RoutineRunner> = Arc::new(move |_job: RoutineJob, _scheduled| {
        let both = both.clone();
        async move {
            both.wait().await;
            JobOutcome::success()
        }
    });
    let mut scheduler = RoutineScheduler::new(dir.path(), runner);
    scheduler.sync_at(&load_routine_jobs(dir.path()).unwrap(), now);
    scheduler.start_at(now);
    let later = now + chrono::Duration::minutes(2);
    let tick = scheduler.tick_at(later);
    let report = tokio::time::timeout(std::time::Duration::from_secs(5), tick)
        .await
        .expect("both ran at once")
        .unwrap();
    assert_eq!(report.outcomes.len(), 2);
}
