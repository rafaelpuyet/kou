// A deleted chat disappears from everywhere, can be recovered whole for a week, and is then erased.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use kou::gateway::EventStore;
use kou::gateway::event_store::{event_kind, event_session_id};
use kou::session::{
    SessionError, SessionErrorCode, SessionStore, TranscriptMessage, TranscriptRole,
};
use kou::storage::open_db;
use kou::trash::{
    ArchiveMark, KEEP_MS, archive_file, chat_dir, delete_chat, list_deleted_chats, mark_archive,
    purge_chat, read_info, restore_chat, restore_chat_with, sweep_trash, write_archive,
};
use kou_protocol::PushEvent;
use tempfile::TempDir;

const DAY: i64 = 86_400_000;

struct World {
    dir: TempDir,
    store: Arc<SessionStore>,
    events: Arc<EventStore>,
    other: String,
    own: PathBuf,
    shared: PathBuf,
    audio: PathBuf,
    recording: PathBuf,
    outside: PathBuf,
    receipt: PathBuf,
}

fn put(path: &Path, text: &str) -> PathBuf {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, text).unwrap();
    path.to_path_buf()
}

fn open(dir: &Path) -> rusqlite::Connection {
    open_db(dir).unwrap()
}

fn millis(iso: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(iso)
        .unwrap()
        .timestamp_millis()
}

fn code(error: SessionError) -> SessionErrorCode {
    match error {
        SessionError::Refused { code, .. } => code,
        other => panic!("unexpected error: {other}"),
    }
}

fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(SessionStore::open(open(dir.path())));
    store.ensure_sessions().unwrap();
    let other = store.create_session("Other").unwrap().id;
    let file = |stamp: &str, name: &str| {
        put(
            &dir.path()
                .join("inbox")
                .join(format!("{}-{name}", stamp.repeat(32))),
            name,
        )
    };
    let own = file("a", "invoice.pdf");
    let shared = file("b", "photo.png");
    let audio = file("c", "voice.wav");
    let call = "call-11111111-2222-3333-4444-555555555555";
    let recording = put(
        &dir.path().join("calls").join(format!("{call}.wav")),
        "call",
    );
    let outside = put(
        &dir.path()
            .join("elsewhere")
            .join(format!("{}-mine.txt", "d".repeat(32))),
        "mine",
    );
    let receipt = put(
        &dir.path()
            .join("push")
            .join("voice-uploads")
            .join(format!("{}.json", "c".repeat(32))),
        r#"{"name":"voice.wav","caption":"","sessionId":"kou"}"#,
    );
    store
        .append_messages(
            "kou",
            &[
                TranscriptMessage::new(
                    TranscriptRole::User,
                    format!(
                        "secret [file {} (application/pdf)] {}",
                        own.display(),
                        outside.display()
                    ),
                ),
                TranscriptMessage {
                    raw: Some(r#"{"role":"assistant"}"#.into()),
                    ..TranscriptMessage::new(TranscriptRole::Assistant, "secret answer")
                },
            ],
        )
        .unwrap();
    store
        .append_messages(
            &other,
            &[TranscriptMessage::new(
                TranscriptRole::User,
                format!("[file {} (image/png)]", shared.display()),
            )],
        )
        .unwrap();
    store.save_summary("kou", "secret summary", 2).unwrap();
    store.record_notice("kou", "secret notice").unwrap();
    {
        let db = open(dir.path());
        db.execute(
            "INSERT INTO pending_subagent_results(agent, id, at, ok) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params!["kou", "sub-1", "2026-01-01T00:00:00.000Z", 1],
        )
        .unwrap();
    }
    let events = Arc::new(EventStore::open(&dir.path().join("push").join("queue.json")).unwrap());
    for value in [
        serde_json::json!({"id": 1, "kind": "message", "at": 100, "text": "secret before sessions"}),
        serde_json::json!({"id": 2, "kind": "user", "at": 101, "sessionId": "kou", "text": "secret",
        "attachments": [
            {"path": own, "mime": "application/pdf", "name": "invoice.pdf"},
            {"path": shared, "mime": "image/png", "name": "photo.png"}
        ]}),
        serde_json::json!({"id": 3, "kind": "call", "at": 102, "sessionId": "kou",
            "callId": call, "durationSeconds": 1, "turns": []}),
        serde_json::json!({"id": 4, "kind": "message", "at": 103, "sessionId": other, "text": "kept"}),
    ] {
        let event: PushEvent = serde_json::from_value(value).unwrap();
        events.append(&event).unwrap();
    }
    World {
        dir,
        store,
        events,
        other,
        own,
        shared,
        audio,
        recording,
        outside,
        receipt,
    }
}

fn kinds_for(events: &EventStore, session: &str) -> Vec<&'static str> {
    events
        .since(0, 100)
        .unwrap()
        .iter()
        .filter(|event| event_session_id(event) == Some(session))
        .map(event_kind)
        .collect()
}

#[test]
fn deleting_hides_everything_and_restoring_returns_it_whole() {
    let w = world();
    let transcript = w.store.load_transcript("kou").unwrap();
    assert_eq!(
        delete_chat(&w.store, "kou").unwrap(),
        ("kou".into(), w.other.clone())
    );

    assert!(w.store.session("kou").unwrap().is_none());
    assert_eq!(w.store.list_sessions().unwrap().len(), 1);
    assert!(w.store.load_transcript("kou").unwrap().is_empty());
    assert!(w.store.last_notice_at("kou").unwrap().is_none());
    assert_eq!(
        w.store
            .append_messages(
                "kou",
                &[TranscriptMessage::new(TranscriptRole::User, "after delete")]
            )
            .unwrap(),
        0
    );
    w.store.record_notice("kou", "after delete").unwrap();
    assert!(w.store.last_notice_at("kou").unwrap().is_none());
    assert!(w.store.load_transcript("kou").unwrap().is_empty());
    let live = w.events.since(0, 100).unwrap();
    assert_eq!(live.len(), 1);
    assert_eq!(live[0].id(), 4);
    {
        let db = open(w.dir.path());
        let notices: i64 = db
            .query_row("SELECT count(*) FROM notices", [], |row| row.get(0))
            .unwrap();
        let pending: i64 = db
            .query_row(
                "SELECT count(*) FROM pending_subagent_results WHERE agent = 'kou'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!((notices, pending), (0, 0));
    }
    for path in [&w.own, &w.audio, &w.recording, &w.receipt] {
        assert!(!path.exists(), "{} stays in the trash", path.display());
    }
    assert!(w.shared.exists(), "a file of another chat stays");
    assert!(
        w.outside.exists(),
        "a file outside the managed folders stays"
    );

    let listed = list_deleted_chats(&w.store).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(
        (listed[0].id.as_str(), listed[0].name.as_str()),
        ("kou", "Kou")
    );
    assert_eq!(
        millis(&listed[0].purge_at) - millis(&listed[0].deleted_at),
        KEEP_MS
    );

    w.store.rename_session(&w.other, "Kou").unwrap();
    let session = restore_chat_with(&w.store, "kou", |_| false).unwrap();
    assert_eq!(
        (
            session.id.as_str(),
            session.name.as_str(),
            session.is_default
        ),
        ("kou", "Kou (2)", false)
    );
    assert_eq!(w.store.load_transcript("kou").unwrap(), transcript);
    assert_eq!(kinds_for(&w.events, "kou"), ["message", "user", "call"]);
    {
        let db = open(w.dir.path());
        let summary: String = db
            .query_row(
                "SELECT body FROM summaries WHERE agent = 'kou'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let notice: String = db
            .query_row("SELECT text FROM notices WHERE agent = 'kou'", [], |row| {
                row.get(0)
            })
            .unwrap();
        let pending: i64 = db
            .query_row(
                "SELECT count(*) FROM pending_subagent_results WHERE agent = 'kou'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            (summary.as_str(), notice.as_str(), pending),
            ("secret summary", "secret notice", 1)
        );
    }
    for path in [&w.own, &w.audio, &w.recording, &w.receipt] {
        assert!(path.exists(), "{} comes back", path.display());
    }
    assert!(w.shared.exists());
    assert!(list_deleted_chats(&w.store).unwrap().is_empty());
    assert!(!chat_dir(w.dir.path(), "kou").exists());
    assert_eq!(
        code(restore_chat(&w.store, "kou").unwrap_err()),
        SessionErrorCode::NotFound
    );
    assert_eq!(
        code(purge_chat(&w.store, "../inbox").unwrap_err()),
        SessionErrorCode::NotFound
    );
}

#[test]
fn expired_deleted_chats_are_erased_and_purge_erases_at_once() {
    let w = world();
    delete_chat(&w.store, "kou").unwrap();
    let deleted_at = millis(&list_deleted_chats(&w.store).unwrap()[0].deleted_at);

    let partial = chat_dir(w.dir.path(), "partial");
    fs::create_dir_all(&partial).unwrap();
    fs::write(partial.join("archive.tmp"), "partial").unwrap();
    let corrupt = chat_dir(w.dir.path(), "corrupt");
    fs::create_dir_all(&corrupt).unwrap();
    fs::write(archive_file(w.dir.path(), "corrupt"), "not a database").unwrap();
    assert_eq!(list_deleted_chats(&w.store).unwrap().len(), 1);

    sweep_trash(&w.store, deleted_at + 6 * DAY).unwrap();
    assert!(!partial.exists(), "a partial delete is dropped");
    assert!(corrupt.exists(), "a corrupt archive is left for recovery");
    assert_eq!(list_deleted_chats(&w.store).unwrap().len(), 1);

    sweep_trash(&w.store, deleted_at + 7 * DAY).unwrap();
    assert!(list_deleted_chats(&w.store).unwrap().is_empty());
    assert!(!chat_dir(w.dir.path(), "kou").exists());
    assert!(!w.own.exists());
    assert!(w.shared.exists());

    let short = w.store.create_session("Short").unwrap();
    delete_chat(&w.store, &short.id).unwrap();
    purge_chat(&w.store, &short.id).unwrap();
    assert!(list_deleted_chats(&w.store).unwrap().is_empty());
    let active: Vec<String> = w
        .store
        .list_sessions()
        .unwrap()
        .into_iter()
        .map(|session| session.id)
        .collect();
    assert_eq!(active, vec![w.other.clone()]);
}

#[test]
fn an_interrupted_delete_or_restore_finishes_on_the_next_pass() {
    let w = world();
    let now = chrono::Utc::now().timestamp_millis();

    {
        let db = open(w.dir.path());
        write_archive(&db, w.dir.path(), "kou", now).unwrap();
    }
    sweep_trash(&w.store, now).unwrap();
    assert_eq!(w.store.load_transcript("kou").unwrap().len(), 2);
    assert!(
        !chat_dir(w.dir.path(), "kou").exists(),
        "an uncommitted delete is dropped"
    );

    w.store
        .delete_session_with("kou", |db| write_archive(db, w.dir.path(), "kou", now))
        .unwrap();
    sweep_trash(&w.store, now).unwrap();
    assert!(kinds_for(&w.events, "kou").is_empty());
    assert!(!w.own.exists());
    let info = read_info(w.dir.path(), "kou").unwrap();
    assert!(info.settled);

    mark_archive(w.dir.path(), "kou", ArchiveMark::Restoring).unwrap();
    sweep_trash(&w.store, now).unwrap();
    let restored = w.store.session("kou").unwrap().unwrap();
    assert_eq!(restored.name, "Kou");
    assert_eq!(w.store.load_transcript("kou").unwrap().len(), 2);
    assert!(w.own.exists());
    assert_eq!(kinds_for(&w.events, "kou"), ["user", "call"]);
    assert!(!chat_dir(w.dir.path(), "kou").exists());
}
