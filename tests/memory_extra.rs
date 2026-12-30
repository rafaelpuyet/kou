// Dreaming: the dated night record, pruning, index compaction and consolidation with an
// injected generator that publishes idempotently and enforces memory limits.
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Local, TimeZone};
use kou::memory::{
    ActivityReportOptions, DREAMING_KEEP_DAYS, DreamingChange, DreamingPlan, DreamingProposal,
    DreamingSources, DreamingState, MemoryLimits, MemoryOptions, MemoryStore,
    append_activity_report, close_dreaming_job_run, close_dreaming_run, compact_dreaming_index,
    dreaming_date, dreaming_run_for_job, ensure_dreaming_run, is_dated_dreaming_folder,
    prune_dreaming_drafts, run_dreaming_night,
};
use tempfile::tempdir;
fn at(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> DateTime<Local> {
    Local
        .with_ymd_and_hms(year, month, day, hour, minute, 0)
        .single()
        .unwrap()
}

#[test]
fn dreaming_record_keeps_logs_index_and_prunes_old_drafts() {
    let dir = tempdir().unwrap();
    let day = at(2026, 12, 11, 4, 0);
    assert_eq!(dreaming_date(day), "11-12-2026");
    assert!(is_dated_dreaming_folder("11-12-2026"));
    assert!(is_dated_dreaming_folder("2026-12-11"));
    assert!(!is_dated_dreaming_folder("notas"));

    ensure_dreaming_run(dir.path(), "11-12-2026", day, None);
    ensure_dreaming_run(dir.path(), "11-12-2026", at(2026, 12, 11, 4, 1), None);
    assert_eq!(
        fs::read_to_string(dir.path().join("dreaming/index.md")).unwrap(),
        "# Dreaming index\n"
    );
    let log_path = dir.path().join("dreaming/11-12-2026/log.md");
    assert_eq!(
        fs::read_to_string(&log_path).unwrap(),
        "# 11-12-2026 — started 04:00\n"
    );
    close_dreaming_run(dir.path(), "11-12-2026", "ok", at(2026, 12, 11, 4, 5), None);
    ensure_dreaming_run(dir.path(), "11-12-2026", at(2026, 12, 11, 4, 10), None);
    let mut body = fs::read_to_string(&log_path).unwrap();
    body.push_str("Checked the schedule.\n");
    fs::write(&log_path, body).unwrap();
    close_dreaming_run(dir.path(), "11-12-2026", "ok", at(2026, 12, 11, 5, 0), None);
    close_dreaming_run(dir.path(), "11-12-2026", "ok", at(2026, 12, 11, 5, 1), None);
    let closed = fs::read_to_string(&log_path).unwrap();
    assert!(closed.contains("unfinished missing review notes"));
    assert!(closed.ends_with("restarted 04:10\nChecked the schedule.\n\n## closed 05:00\n"));

    let prune_dir = tempdir().unwrap();
    let root = prune_dir.path().join("dreaming");
    for name in [
        "20-10-2026",
        "13-10-2026",
        "12-10-2026",
        "11-10-2026",
        "2026-10-10",
        "notas",
    ] {
        fs::create_dir_all(root.join(name)).unwrap();
    }
    fs::write(root.join("11-10-2026/log.md"), "# 11-10-2026\nverified\n").unwrap();
    fs::write(root.join("11-10-2026/proposal-prices.md"), "draft\n").unwrap();
    fs::write(
        root.join("index.md"),
        "# Dreaming index\n11-10-2026 | 04:00 | prices | proposed | 11-10-2026/proposal-prices.md\n",
    )
    .unwrap();
    let mut removed = prune_dreaming_drafts(
        prune_dir.path(),
        None,
        DREAMING_KEEP_DAYS,
        at(2026, 10, 20, 4, 0),
    )
    .unwrap();
    removed.sort();
    assert_eq!(removed, vec!["11-10-2026", "12-10-2026", "13-10-2026"]);
    let mut names: Vec<String> = fs::read_dir(&root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(
        names,
        vec![
            "11-10-2026",
            "20-10-2026",
            "2026-10-10",
            "index.md",
            "notas"
        ]
    );
    assert!(
        fs::read_to_string(root.join("11-10-2026/log.md"))
            .unwrap()
            .contains("verified")
    );
    assert!(!root.join("11-10-2026/proposal-prices.md").exists());
    assert!(
        fs::read_to_string(root.join("index.md"))
            .unwrap()
            .contains("prices")
    );

    let compact_dir = tempdir().unwrap();
    ensure_dreaming_run(
        compact_dir.path(),
        "11-12-2026",
        at(2026, 12, 11, 4, 0),
        None,
    );
    let index = compact_dir.path().join("dreaming/index.md");
    fs::write(
        &index,
        [
            "# Dreaming index",
            "10-12-2026 | 04:00 | prices | proposed | 10-12-2026/proposal-prices.md",
            "11-12-2026 | 04:00 | prices | applied | prices.md",
            "11-12-2026 | 04:00 | classes | idea | 11-12-2026/log.md",
        ]
        .join("\n")
            + "\n",
    )
    .unwrap();
    compact_dreaming_index(compact_dir.path(), None, at(2026, 12, 11, 0, 0));
    let compacted = fs::read_to_string(&index).unwrap();
    assert!(!compacted.contains("proposed | 10-12-2026"));
    assert!(compacted.contains("prices | applied"));
    assert!(compacted.contains("classes | idea"));
}

#[test]
fn dreaming_consolidation_publishes_idempotently_and_enforces_limits() {
    let dir = tempdir().unwrap();
    let opts = MemoryOptions::default();
    let limits = MemoryLimits {
        user: Some(40),
        memory: Some(30),
    };
    let store = MemoryStore::new(dir.path(), &opts, limits).unwrap();
    store
        .write("notes/trip.md", "# Trip\n\nBudget 4000.", None)
        .unwrap();
    let user_dir = dir.path().join("profiles/default");
    fs::create_dir_all(&user_dir).unwrap();
    fs::write(user_dir.join("USER.md"), "# User\n\nName: Ada\n").unwrap();
    let journal_dir = dir.path().join("memory/journal/default");
    fs::create_dir_all(&journal_dir).unwrap();
    fs::write(
        journal_dir.join("11-12-2026.md"),
        "# Journal\n\nBudget discussed.\n",
    )
    .unwrap();
    append_activity_report(
        dir.path(),
        "11-12-2026",
        "[routine:alpha] checked budget",
        None,
        None,
        Some(ActivityReportOptions {
            at: Some(at(2026, 12, 11, 10, 0)),
            ..ActivityReportOptions::default()
        }),
    )
    .unwrap();
    let user_version = store.read_raw("profiles/default/USER.md").unwrap().version;
    let trip_version = store.read_raw("notes/trip.md").unwrap().version;
    let seen = Arc::new(Mutex::new(None::<DreamingSources>));
    let calls = Arc::new(AtomicUsize::new(0));
    let make_generator = |seen: Arc<Mutex<Option<DreamingSources>>>,
                          calls: Arc<AtomicUsize>,
                          user_version: String,
                          trip_version: String| {
        move |sources: &DreamingSources| {
            calls.fetch_add(1, Ordering::SeqCst);
            *seen.lock().unwrap() = Some(sources.clone());
            Ok(DreamingPlan {
                log: "Reviewed the day.".to_owned(),
                proposals: vec![DreamingProposal {
                    subject: "prices".to_owned(),
                    state: DreamingState::Proposed,
                    path: String::new(),
                    content: "# Prices\n\nProposal body.".to_owned(),
                }],
                changes: vec![
                    DreamingChange {
                        path: "profiles/default/USER.md".to_owned(),
                        content: "# User\n\nName: Ada Lovelace\n".to_owned(),
                        version: Some(user_version.clone()),
                    },
                    DreamingChange {
                        path: "notes/trip.md".to_owned(),
                        content: "# Trip\n\nBudget 5000.".to_owned(),
                        version: Some(trip_version.clone()),
                    },
                ],
            })
        }
    };
    let now = at(2026, 12, 11, 4, 0);
    let first = run_dreaming_night(
        dir.path(),
        Some(&opts),
        limits,
        now,
        make_generator(
            Arc::clone(&seen),
            Arc::clone(&calls),
            user_version.clone(),
            trip_version.clone(),
        ),
    )
    .unwrap();
    assert_eq!(first.date, "11-12-2026");
    assert!(first.journal_present);
    assert_eq!(first.activity_entries, 1);
    assert_eq!(first.notes_read, 1);
    assert_eq!(
        (
            first.changes_applied,
            first.proposals_written,
            first.index_lines_added
        ),
        (2, 1, 1)
    );
    let sources = seen.lock().unwrap().clone().unwrap();
    assert!(sources.journal.unwrap().contains("Budget discussed"));
    assert!(sources.activity[0].body.contains("checked budget"));
    assert_eq!(sources.notes[0].path, "notes/trip.md");
    assert!(sources.user.unwrap().contains("Ada"));
    let night = dir.path().join("dreaming/11-12-2026");
    assert_eq!(
        fs::read_to_string(night.join("proposal-prices.md")).unwrap(),
        "# Prices\n\nProposal body."
    );
    let log = fs::read_to_string(night.join("log.md")).unwrap();
    assert!(log.contains("Reviewed the day.") && log.contains("## closed 04:00"));
    let index = fs::read_to_string(dir.path().join("dreaming/index.md")).unwrap();
    assert!(
        index.contains("11-12-2026 | 04:00 | prices | proposed | 11-12-2026/proposal-prices.md")
    );
    assert_eq!(
        fs::read_to_string(user_dir.join("USER.md")).unwrap(),
        "# User\n\nName: Ada Lovelace\n"
    );
    assert_eq!(
        store.read_raw("notes/trip.md").unwrap().content,
        "# Trip\n\nBudget 5000."
    );

    let second = run_dreaming_night(
        dir.path(),
        Some(&opts),
        limits,
        now,
        make_generator(
            Arc::clone(&seen),
            Arc::clone(&calls),
            user_version.clone(),
            trip_version,
        ),
    )
    .unwrap();
    assert_eq!(
        (
            second.changes_applied,
            second.proposals_written,
            second.index_lines_added
        ),
        (0, 0, 0)
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("dreaming/index.md"))
            .unwrap()
            .matches("| prices |")
            .count(),
        1
    );
    assert_eq!(
        fs::read_to_string(night.join("log.md"))
            .unwrap()
            .matches("Reviewed the day.")
            .count(),
        1
    );

    let current_version = store.read_raw("profiles/default/USER.md").unwrap().version;
    let invalid = run_dreaming_night(dir.path(), Some(&opts), limits, now, |_| {
        Ok(DreamingPlan {
            log: "Tried too much.".to_owned(),
            proposals: Vec::new(),
            changes: vec![DreamingChange {
                path: "profiles/default/USER.md".to_owned(),
                content: "x".repeat(50),
                version: Some(current_version.clone()),
            }],
        })
    });
    assert!(invalid.unwrap_err().to_string().contains("exceeds limit"));
    assert_eq!(
        fs::read_to_string(user_dir.join("USER.md")).unwrap(),
        "# User\n\nName: Ada Lovelace\n"
    );
    let log = fs::read_to_string(night.join("log.md")).unwrap();
    assert!(log.contains("## unfinished") && log.contains("exceeds limit"));

    let job = kou::routine::default_dreaming_record("2026-12-11T00:00:00Z");
    let context = dreaming_run_for_job(&job, dir.path(), Some(&opts), at(2026, 12, 11, 4, 5))
        .unwrap()
        .unwrap();
    assert_eq!(context.date, "11-12-2026");
    assert!(context.draft_root.ends_with("11-12-2026"));
    assert!(context.log_path.exists());
    assert_eq!(
        (
            context.window_start.format("%H:%M").to_string().as_str(),
            context.window_end.format("%H:%M").to_string().as_str()
        ),
        ("03:50", "03:50")
    );
    close_dreaming_job_run(&context, "ok", at(2026, 12, 11, 4, 6), Some(&opts));
    let other = kou::routine::default_journal_close_record("2026-12-11T00:00:00Z");
    assert!(
        dreaming_run_for_job(&other, dir.path(), Some(&opts), now)
            .unwrap()
            .is_none()
    );
}
