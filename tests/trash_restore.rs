// Deleting a chat also hides and returns its routines and to-dos, and purging erases their
// notification inbox.
use std::path::Path;
use std::sync::Arc;

use kou::routine::{
    NotificationBatch, NotificationBatchEvent, NotificationInboxJob, RoutineJob, RoutineJobDef,
    RoutineNotifications, Schedule, define_routine_job, get_notification_cursor,
    ingest_notification_batch, list_notification_cases, load_routine_jobs, load_state, log_state,
    save_routine_jobs,
};
use kou::session::SessionStore;
use kou::storage::open_db;
use kou::tools::todo::{TodoItem, TodoStore, load_todo_items, save_todo_items};
use kou::trash::{
    ItemKind, archive_file, chat_dir, delete_chat, purge_chat, read_items, restore_chat,
    save_items, sweep_trash, write_archive,
};
use tempfile::TempDir;

const OLD: &str = "2026-01-01T00:00:00.000Z";
const DAY: i64 = 86_400_000;

fn routine(
    name: &str,
    session_id: &str,
    schedule: Schedule,
    notifications: Option<RoutineNotifications>,
) -> RoutineJob {
    let mut job = define_routine_job(RoutineJobDef {
        name: name.to_owned(),
        schedule: Some(schedule),
        prompt: "check".to_owned(),
        session_id: Some(session_id.to_owned()),
        notifications,
        ..RoutineJobDef::default()
    })
    .unwrap();
    job.created_at = OLD.to_owned();
    job.updated_at = OLD.to_owned();
    job
}

fn todo(id: &str, session_id: &str) -> TodoItem {
    TodoItem {
        id: id.to_owned(),
        title: format!("todo {id}"),
        content: None,
        context: None,
        due: None,
        next_check_at: None,
        session_id: Some(session_id.to_owned()),
        record: None,
        created_at: OLD.to_owned(),
        updated_at: OLD.to_owned(),
    }
}

fn notifications() -> RoutineNotifications {
    RoutineNotifications {
        script_path: "alerts/check.mjs".to_owned(),
        runtime: Some("node".to_owned()),
        interval_ms: 60_000,
        prompt: "notify me".to_owned(),
        target: None,
        cooldown_ms: None,
        max_wait_ms: None,
    }
}

fn world() -> (TempDir, Arc<SessionStore>, String, RoutineJob) {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(SessionStore::open(open_db(dir.path()).unwrap()));
    store.ensure_sessions().unwrap();
    let other = store.create_session("Other").unwrap().id;
    let alerts = routine("alerts", "kou", Schedule::Events, Some(notifications()));
    let jobs = vec![
        routine("daily", "kou", Schedule::Daily { hour: 9, minute: 0 }, None),
        routine(
            "reminder",
            "kou",
            Schedule::Once {
                run_at: OLD.to_owned(),
            },
            None,
        ),
        alerts.clone(),
        routine("kept", &other, Schedule::Daily { hour: 9, minute: 0 }, None),
    ];
    save_routine_jobs(dir.path(), &jobs).unwrap();
    log_state(dir.path(), "daily", "secret progress", None, None, None).unwrap();
    save_todo_items(
        dir.path(),
        &TodoStore {
            next_id: 4,
            items: vec![
                todo("t-1", "kou"),
                todo("t-2", &other),
                todo("t-3", " kou "),
            ],
        },
    )
    .unwrap();
    let inbox = NotificationInboxJob::from_job(&alerts);
    ingest_notification_batch(
        dir.path(),
        &inbox,
        &NotificationBatch {
            cursor: Some("cursor-1".to_owned()),
            events: vec![NotificationBatchEvent {
                id: "event-1".to_owned(),
                group: None,
                at: "2026-01-01T00:00:00.000Z".to_owned(),
                snapshot: "something changed".to_owned(),
            }],
        },
    )
    .unwrap();
    assert_eq!(
        list_notification_cases(dir.path(), &inbox, 10, 0)
            .unwrap()
            .len(),
        1
    );
    (dir, store, other, alerts)
}

fn job_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = load_routine_jobs(dir)
        .unwrap()
        .into_iter()
        .map(|job| job.name)
        .collect();
    names.sort();
    names
}

fn todo_ids(dir: &Path) -> Vec<String> {
    let mut ids: Vec<String> = load_todo_items(dir)
        .unwrap()
        .items
        .into_iter()
        .map(|item| item.id)
        .collect();
    ids.sort();
    ids
}

#[test]
fn deleting_a_session_hides_its_routines_and_todos_and_restoring_returns_them() {
    let (dir, store, _other, alerts) = world();
    delete_chat(&store, "kou").unwrap();

    assert_eq!(job_names(dir.path()), vec!["kept"]);
    assert_eq!(todo_ids(dir.path()), vec!["t-2"]);
    assert_eq!(load_state(dir.path(), "daily").unwrap().entries.len(), 0);
    let archived_routines: Vec<kou::routine::SavedRoutine> =
        read_items(dir.path(), "kou", ItemKind::Routine).unwrap();
    assert_eq!(archived_routines.len(), 3);
    let archived_todos: Vec<TodoItem> = read_items(dir.path(), "kou", ItemKind::Todo).unwrap();
    assert_eq!(archived_todos.len(), 2);

    let before = chrono::Utc::now().timestamp_millis();
    let session = restore_chat(&store, "kou").unwrap();
    assert_eq!(session.id, "kou");
    assert_eq!(
        job_names(dir.path()),
        vec!["alerts", "daily", "kept", "reminder"]
    );
    let jobs = load_routine_jobs(dir.path()).unwrap();
    let daily = jobs.iter().find(|job| job.name == "daily").unwrap();
    let reminder = jobs.iter().find(|job| job.name == "reminder").unwrap();
    let restored_alerts = jobs.iter().find(|job| job.name == "alerts").unwrap();
    assert!(
        daily
            .updated_at
            .parse::<chrono::DateTime<chrono::Utc>>()
            .unwrap()
            .timestamp_millis()
            >= before
    );
    assert!(!daily.paused);
    assert!(reminder.paused, "an overdue one-shot comes back paused");
    assert_eq!(restored_alerts.notifications, alerts.notifications);
    let state = load_state(dir.path(), "daily").unwrap();
    assert_eq!(
        state.entries.first().map(|entry| entry.summary.as_str()),
        Some("secret progress")
    );
    assert_eq!(todo_ids(dir.path()), vec!["t-1", "t-2", "t-3"]);
    assert_eq!(load_todo_items(dir.path()).unwrap().next_id, 4);
    assert!(!chat_dir(dir.path(), "kou").exists());
}

#[test]
fn purging_and_expiry_clean_notification_inboxes_and_archived_items() {
    let (dir, store, _other, alerts) = world();
    let inbox = NotificationInboxJob::from_job(&alerts);
    delete_chat(&store, "kou").unwrap();
    assert_eq!(
        list_notification_cases(dir.path(), &inbox, 10, 0)
            .unwrap()
            .len(),
        1
    );
    purge_chat(&store, "kou").unwrap();
    assert!(
        list_notification_cases(dir.path(), &inbox, 10, 0)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        get_notification_cursor(dir.path(), &inbox)
            .unwrap()
            .as_deref(),
        None
    );
    assert!(!chat_dir(dir.path(), "kou").exists());
    assert_eq!(todo_ids(dir.path()), vec!["t-2"]);
    assert_eq!(job_names(dir.path()), vec!["kept"]);

    let second = tempfile::tempdir().unwrap();
    let store = Arc::new(SessionStore::open(open_db(second.path()).unwrap()));
    store.ensure_sessions().unwrap();
    store.create_session("Other").unwrap();
    let alerts = routine("alerts", "kou", Schedule::Events, Some(notifications()));
    save_routine_jobs(second.path(), std::slice::from_ref(&alerts)).unwrap();
    save_todo_items(
        second.path(),
        &TodoStore {
            next_id: 2,
            items: vec![todo("t-1", "kou")],
        },
    )
    .unwrap();
    let inbox = NotificationInboxJob::from_job(&alerts);
    ingest_notification_batch(
        second.path(),
        &inbox,
        &NotificationBatch {
            cursor: None,
            events: vec![NotificationBatchEvent {
                id: "event-1".to_owned(),
                group: None,
                at: OLD.to_owned(),
                snapshot: "changed".to_owned(),
            }],
        },
    )
    .unwrap();
    delete_chat(&store, "kou").unwrap();
    sweep_trash(&store, chrono::Utc::now().timestamp_millis() + 7 * DAY).unwrap();
    assert!(
        list_notification_cases(second.path(), &inbox, 10, 0)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        get_notification_cursor(second.path(), &inbox).unwrap(),
        None
    );
    assert!(todo_ids(second.path()).is_empty());
    assert!(job_names(second.path()).is_empty());
    assert!(!chat_dir(second.path(), "kou").exists());
}

#[test]
fn legacy_and_partial_archives_keep_working() {
    // An archive written before items existed restores its chat without failing.
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(SessionStore::open(open_db(dir.path()).unwrap()));
    store.ensure_sessions().unwrap();
    store.create_session("Other").unwrap();
    store
        .append_messages(
            "kou",
            &[kou::session::TranscriptMessage::new(
                kou::session::TranscriptRole::User,
                "legacy message",
            )],
        )
        .unwrap();
    delete_chat(&store, "kou").unwrap();
    {
        let db = rusqlite::Connection::open(archive_file(dir.path(), "kou")).unwrap();
        db.execute_batch("DROP TABLE items").unwrap();
    }
    restore_chat(&store, "kou").unwrap();
    assert_eq!(store.load_transcript("kou").unwrap().len(), 1);
    assert!(!chat_dir(dir.path(), "kou").exists());

    // An interrupted delete with the old schema finishes and archives routines and to-dos.
    let (dir2, store2, _other, _alerts) = world();
    store2
        .delete_session_with("kou", |db| {
            write_archive(
                db,
                dir2.path(),
                "kou",
                chrono::Utc::now().timestamp_millis(),
            )
        })
        .unwrap();
    {
        let db = rusqlite::Connection::open(archive_file(dir2.path(), "kou")).unwrap();
        db.execute_batch("DROP TABLE items").unwrap();
    }
    sweep_trash(&store2, chrono::Utc::now().timestamp_millis()).unwrap();
    let archived: Vec<kou::routine::SavedRoutine> =
        read_items(dir2.path(), "kou", ItemKind::Routine).unwrap();
    assert_eq!(archived.len(), 3);
    assert_eq!(job_names(dir2.path()), vec!["kept"]);
    restore_chat(&store2, "kou").unwrap();
    assert_eq!(
        job_names(dir2.path()),
        vec!["alerts", "daily", "kept", "reminder"]
    );
    assert_eq!(todo_ids(dir2.path()), vec!["t-1", "t-2", "t-3"]);

    // Saving items into an archive that has no items table adds it.
    let dir3 = tempfile::tempdir().unwrap();
    let store3 = Arc::new(SessionStore::open(open_db(dir3.path()).unwrap()));
    store3.ensure_sessions().unwrap();
    store3.create_session("Other").unwrap();
    store3
        .delete_session_with("kou", |db| {
            write_archive(
                db,
                dir3.path(),
                "kou",
                chrono::Utc::now().timestamp_millis(),
            )
        })
        .unwrap();
    {
        let db = rusqlite::Connection::open(archive_file(dir3.path(), "kou")).unwrap();
        db.execute_batch("DROP TABLE items").unwrap();
    }
    save_items(
        dir3.path(),
        "kou",
        ItemKind::Todo,
        &[("t-9".to_owned(), todo("t-9", "kou"))],
    )
    .unwrap();
    let items: Vec<TodoItem> = read_items(dir3.path(), "kou", ItemKind::Todo).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].id, "t-9");
}
