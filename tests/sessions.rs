// Sessions: the first boot creates the migrated default, names are unique and bounded, the
// default never disappears, and a transcript keeps its order and its raw rows.
use kou::session::{
    DEFAULT_SESSION_NAME, LEGACY_SESSION_ID, SessionErrorCode, SessionStore, TranscriptMessage,
    TranscriptRole,
};

fn store() -> SessionStore {
    SessionStore::in_memory().unwrap()
}

fn code(error: kou::session::SessionError) -> SessionErrorCode {
    match error {
        kou::session::SessionError::Refused { code, .. } => code,
        other => panic!("unexpected error: {other}"),
    }
}

#[test]
fn the_first_boot_creates_the_migrated_default_session() {
    let store = store();
    let sessions = store.list_sessions().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, LEGACY_SESSION_ID);
    assert_eq!(sessions[0].name, DEFAULT_SESSION_NAME);
    assert!(sessions[0].is_default);
    assert_eq!(store.default_session_id().unwrap(), LEGACY_SESSION_ID);
}

#[test]
fn names_are_collapsed_bounded_and_unique_ignoring_case() {
    let store = store();
    let created = store.create_session("  Work   notes ").unwrap();
    assert_eq!(created.name, "Work notes");
    assert!(!created.is_default);

    let duplicate = store.create_session("work NOTES").unwrap_err();
    assert_eq!(code(duplicate), SessionErrorCode::DuplicateName);

    let too_long = store.create_session(&"a".repeat(61)).unwrap_err();
    assert_eq!(code(too_long), SessionErrorCode::InvalidName);

    let blank = store.create_session("   ").unwrap_err();
    assert_eq!(code(blank), SessionErrorCode::InvalidName);
}

#[test]
fn a_session_can_be_renamed_and_pointed_at_a_model_profile() {
    let store = store();
    let session = store.create_session("Draft").unwrap();
    let renamed = store.rename_session(&session.id, "Final").unwrap();
    assert_eq!(renamed.name, "Final");

    let with_profile = store.set_session_profile(&session.id, "work").unwrap();
    assert_eq!(with_profile.model_profile.as_deref(), Some("work"));
    let cleared = store.set_session_profile(&session.id, "").unwrap();
    assert!(cleared.model_profile.is_none());

    let invalid = store
        .set_session_profile(&session.id, "bad id!")
        .unwrap_err();
    assert_eq!(code(invalid), SessionErrorCode::InvalidName);
}

#[test]
fn deleting_the_default_hands_the_flag_to_the_oldest_remaining_session() {
    let store = store();
    let work = store.create_session("Work").unwrap();
    assert_eq!(store.default_session_id().unwrap(), LEGACY_SESSION_ID);

    let (deleted, default_id) = store.delete_session(LEGACY_SESSION_ID).unwrap();
    assert_eq!(deleted, LEGACY_SESSION_ID);
    assert_eq!(default_id, work.id);
    assert_eq!(store.default_session_id().unwrap(), work.id);

    let last = store.delete_session(&work.id).unwrap_err();
    assert_eq!(code(last), SessionErrorCode::LastSession);
}

#[test]
fn a_transcript_keeps_its_order_and_its_rows() {
    let store = store();
    store
        .append_messages(
            LEGACY_SESSION_ID,
            &[
                TranscriptMessage::new(TranscriptRole::User, "hola"),
                TranscriptMessage {
                    raw: Some(r#"{"tool_calls":[]}"#.to_owned()),
                    ..TranscriptMessage::new(TranscriptRole::Assistant, "hi")
                },
                TranscriptMessage::new(TranscriptRole::Tool, "ok"),
            ],
        )
        .unwrap();

    let transcript = store.load_transcript(LEGACY_SESSION_ID).unwrap();
    assert_eq!(transcript.len(), 3);
    assert_eq!(transcript[0].role, TranscriptRole::User);
    assert_eq!(transcript[1].raw.as_deref(), Some(r#"{"tool_calls":[]}"#));
    assert!(
        transcript[0].at.is_some(),
        "a row keeps when it was written"
    );

    let window = store.load_transcript_from(LEGACY_SESSION_ID, 2).unwrap();
    assert_eq!(window.len(), 1);
    assert_eq!(window[0].content, "ok");
}

#[test]
fn the_raw_message_the_model_received_is_kept_for_replay() {
    let store = store();
    store
        .append_messages(
            LEGACY_SESSION_ID,
            &[TranscriptMessage::new(TranscriptRole::User, "hola")],
        )
        .unwrap();
    store
        .save_sent_user_message(LEGACY_SESSION_ID, "hola", "[msg:1] hola")
        .unwrap();
    let transcript = store.load_transcript(LEGACY_SESSION_ID).unwrap();
    assert_eq!(transcript[0].raw.as_deref(), Some("[msg:1] hola"));
}

#[test]
fn a_summary_and_its_cursor_move_together_and_the_cursor_never_rewinds() {
    let store = store();
    store.save_summary(LEGACY_SESSION_ID, "first", 4).unwrap();
    assert_eq!(store.summary_body(LEGACY_SESSION_ID).unwrap(), "first");
    assert_eq!(store.meta(LEGACY_SESSION_ID).unwrap().cursor, 4);

    store.save_summary(LEGACY_SESSION_ID, "second", 2).unwrap();
    assert_eq!(store.summary_body(LEGACY_SESSION_ID).unwrap(), "second");
    assert_eq!(
        store.meta(LEGACY_SESSION_ID).unwrap().cursor,
        4,
        "a later compaction cannot rewind"
    );
}

#[test]
fn a_deleted_chat_does_not_get_its_content_back() {
    let store = store();
    let work = store.create_session("Work").unwrap();
    store
        .append_messages(
            &work.id,
            &[TranscriptMessage::new(TranscriptRole::User, "before")],
        )
        .unwrap();
    store.delete_session(&work.id).unwrap();

    store
        .append_messages(
            &work.id,
            &[TranscriptMessage::new(TranscriptRole::User, "after")],
        )
        .unwrap();
    assert!(store.load_transcript(&work.id).unwrap().is_empty());
    store.record_notice(&work.id, "notice").unwrap();
    assert!(store.last_notice_at(&work.id).unwrap().is_none());
}

#[test]
fn a_requested_session_resolves_or_fails_with_its_reason() {
    let store = store();
    let work = store.create_session("Work").unwrap();
    assert_eq!(store.resolve_session_id(Some(&work.id)).unwrap(), work.id);
    assert_eq!(store.resolve_session_id(None).unwrap(), LEGACY_SESSION_ID);
    assert_eq!(
        store.resolve_session_id(Some("   ")).unwrap(),
        LEGACY_SESSION_ID
    );

    let missing = store.resolve_session_id(Some("nope")).unwrap_err();
    assert_eq!(code(missing), SessionErrorCode::NotFound);
}
