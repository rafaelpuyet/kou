// Flows of subagent result delivery to the parent: format, dedupe, pending and retry.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use kou::session::{SessionStore, TranscriptRole};
use kou::storage::open_db;
use kou::subagents::{
    CancelToken, NoticeMessage, ParentDelivery, SubagentOutcome, delegate_task_description,
    delegate_task_description_with, delegate_task_schema, deliver_to_parent,
    format_subagent_result, list_pending_subagent_results, subagent_notice_message,
    subagent_result_message, subagent_result_tag, subagent_result_trigger,
};
use serde_json::json;
use tempfile::TempDir;

fn outcome(id: &str, ok: bool, result: &str) -> SubagentOutcome {
    SubagentOutcome {
        id: id.to_owned(),
        goal: "finish the report".to_owned(),
        ok,
        result: result.to_owned(),
    }
}

fn transcript(dir: &std::path::Path, agent: &str) -> Vec<kou::session::TranscriptMessage> {
    SessionStore::open(open_db(dir).unwrap())
        .load_transcript(agent)
        .unwrap()
}

#[tokio::test]
async fn deliver_to_parent_formats_dedupes_and_writes_one_tagged_message() {
    let dir = TempDir::new().unwrap();
    let store = Arc::new(SessionStore::open(open_db(dir.path()).unwrap()));
    let parent = store.create_session("Parent").unwrap();
    let out = outcome("child-1", true, "report done");
    let at = "2026-01-02T03:04:05.000Z";
    let tag = format!("[subagent-result:{}]", subagent_result_tag("child-1", at));
    let expected = format!("[subagent finished] {tag} goal: finish the report\n\nreport done");
    assert_eq!(
        format_subagent_result(&out, Some(&subagent_result_tag("child-1", at))),
        expected
    );
    assert_eq!(
        format_subagent_result(&out, None),
        "[subagent finished] goal: finish the report\n\nreport done"
    );
    assert_eq!(
        format_subagent_result(&outcome("child-1", false, "  "), None),
        "[subagent failed] goal: finish the report\n\nThe subagent finished without a result."
    );
    let message = subagent_result_message(&out, at);
    assert_eq!(message.role, TranscriptRole::Assistant);
    assert_eq!(message.name.as_deref(), Some("delegate_task"));
    assert_eq!(message.at.as_deref(), Some(at));
    assert_eq!(message.content, expected);

    let delivered = deliver_to_parent(dir.path(), &out, Some(at), &parent.id)
        .await
        .unwrap();
    assert_eq!(
        (
            delivered.attempts,
            delivered.deduplicated,
            delivered.parent_missing,
            delivered.pending
        ),
        (0, false, false, false)
    );
    let parent_messages = transcript(dir.path(), &parent.id);
    assert_eq!(parent_messages.len(), 1);
    assert_eq!(parent_messages[0].content, expected);
    let child_messages = transcript(dir.path(), "session-child-1");
    assert_eq!(child_messages.len(), 1);
    assert_eq!(child_messages[0].content, expected);

    let repeated = deliver_to_parent(dir.path(), &out, Some(at), &parent.id)
        .await
        .unwrap();
    assert!(repeated.deduplicated);
    assert_eq!(transcript(dir.path(), &parent.id).len(), 1);
    assert_eq!(transcript(dir.path(), "session-child-1").len(), 1);

    let injected = ParentDelivery::transcript_only(dir.path())
        .with_store(store.clone())
        .without_child_notice();
    let other = outcome("child-2", true, "second");
    injected
        .deliver(&other, Some(at), &parent.id)
        .await
        .unwrap();
    assert_eq!(transcript(dir.path(), &parent.id).len(), 2);

    let missing = deliver_to_parent(dir.path(), &out, Some(at), "no-such-chat")
        .await
        .unwrap();
    assert!(missing.parent_missing);
}

#[tokio::test]
async fn parent_delivery_retries_pending_notices_and_reports_each_result_once() {
    let dir = TempDir::new().unwrap();
    let store = SessionStore::open(open_db(dir.path()).unwrap());
    let parent = store.create_session("Parent").unwrap();
    let out = outcome("child-1", true, "ready");
    let at = "2026-01-02T03:04:05.000Z";
    let attempts = Arc::new(AtomicUsize::new(0));
    let scheduled: Arc<Mutex<Vec<NoticeMessage>>> = Arc::new(Mutex::new(Vec::new()));
    let attempts_schedule = attempts.clone();
    let scheduled_schedule = scheduled.clone();
    let flaky = ParentDelivery::new(
        dir.path(),
        Arc::new(move |message: NoticeMessage| {
            let attempts_schedule = attempts_schedule.clone();
            let scheduled_schedule = scheduled_schedule.clone();
            Box::pin(async move {
                scheduled_schedule.lock().unwrap().push(message);
                let attempt = attempts_schedule.fetch_add(1, Ordering::SeqCst);
                if attempt < 2 {
                    Err("channel unavailable".to_owned())
                } else {
                    Ok(())
                }
            })
        }),
    )
    .with_retry_delay_ms(5)
    .with_max_attempts(3);
    let delivered = flaky.deliver(&out, Some(at), &parent.id).await.unwrap();
    assert_eq!((delivered.attempts, delivered.pending), (3, false));
    assert!(
        list_pending_subagent_results(dir.path(), &parent.id)
            .unwrap()
            .is_empty()
    );
    let seen = scheduled.lock().unwrap().clone();
    assert_eq!(seen.len(), 3);
    let marker = "[subagent-result:child-1@2026-01-02T03:04:05.000Z]";
    let trigger = format!(
        "[subagent notice] A background subagent finished. Its result is the message tagged {marker}, which is not necessarily the previous message; read it and decide whether there is anything worth telling the user."
    );
    for message in &seen {
        assert_eq!(message.session_id, parent.id);
        assert_eq!(message.id, "child-1");
        assert_eq!(message.name, "delegate_task");
        assert_eq!(message.text, trigger);
    }
    assert_eq!(
        subagent_result_trigger(&kou::subagents::PendingSubagentResult {
            id: "child-1".into(),
            at: at.into(),
            ok: true,
        }),
        trigger
    );
    let failed_notice = kou::subagents::PendingSubagentResult {
        id: "child-1".into(),
        at: at.into(),
        ok: false,
    };
    assert_eq!(
        subagent_result_trigger(&failed_notice),
        format!(
            "[subagent notice] A background subagent did not produce a result; the message tagged {marker} says why."
        )
    );
    let notice_message = subagent_notice_message(&parent.id, &failed_notice);
    assert_eq!(notice_message.session_id, parent.id);
    assert_eq!(notice_message.id, "child-1");
    assert_eq!(notice_message.text, subagent_result_trigger(&failed_notice));
    let parent_messages = transcript(dir.path(), &parent.id);
    let result_messages: Vec<_> = parent_messages
        .iter()
        .filter(|message| message.name.as_deref() == Some("delegate_task"))
        .collect();
    assert_eq!(result_messages.len(), 1);
    assert!(result_messages[0].content.contains("ready"));

    // A bounded failure keeps the notice pending; a later pass delivers it once.
    let second = outcome("child-2", false, "worker error");
    let second_at = "2026-01-02T04:05:06.000Z";
    let failing = ParentDelivery::new(
        dir.path(),
        Arc::new(|_message: NoticeMessage| Box::pin(async { Err("still down".to_owned()) })),
    )
    .with_retry_delay_ms(1)
    .with_max_attempts(2);
    let error = failing
        .deliver(&second, Some(second_at), &parent.id)
        .await
        .unwrap_err();
    assert!(error.contains("left pending"), "{error}");
    let pending = list_pending_subagent_results(dir.path(), &parent.id).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(
        (
            pending[0].id.as_str(),
            pending[0].at.as_str(),
            pending[0].ok
        ),
        ("child-2", second_at, false)
    );
    let parent_after_failure = transcript(dir.path(), &parent.id);
    assert_eq!(
        parent_after_failure
            .iter()
            .filter(|message| message.content.contains("child-2@"))
            .count(),
        1
    );

    let recovered = ParentDelivery::new(
        dir.path(),
        Arc::new(|_message: NoticeMessage| Box::pin(async { Ok(()) })),
    );
    assert_eq!(
        recovered
            .resume_pending(std::slice::from_ref(&parent.id))
            .await
            .unwrap(),
        1
    );
    assert!(
        list_pending_subagent_results(dir.path(), &parent.id)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        transcript(dir.path(), &parent.id)
            .iter()
            .filter(|message| message.content.contains("child-2@"))
            .count(),
        1
    );

    // An aborted retry loop returns with the notice still pending and no extra wake-ups.
    let third = outcome("child-3", true, "late");
    let token = CancelToken::new();
    token.cancel("shutdown");
    let wakeups = Arc::new(AtomicUsize::new(0));
    let wakeups_schedule = wakeups.clone();
    let cancelled = ParentDelivery::new(
        dir.path(),
        Arc::new(move |_message: NoticeMessage| {
            wakeups_schedule.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }),
    )
    .with_retry_delay_ms(60_000)
    .with_cancel(token);
    let stopped = cancelled
        .deliver(&third, Some(at), &parent.id)
        .await
        .unwrap();
    assert!(stopped.pending && stopped.attempts == 0);
    assert_eq!(wakeups.load(Ordering::SeqCst), 0);
    assert_eq!(
        list_pending_subagent_results(dir.path(), &parent.id)
            .unwrap()
            .iter()
            .filter(|notice| notice.id == "child-3")
            .count(),
        1
    );
}

#[test]
fn delegate_task_tool_contract_text_matches_baseline() {
    let base = "Manages subagent sessions with their own history. Actions: start (launch with prompt and optional context; goal true runs it as a goal), send (new prompt, interrupts current run), tail (recent output), list (your own sessions and running state), finish (delete session). In a goal session a fresh reviewer checks the final answer against the goal after each run: it either approves (the result arrives as finished), returns feedback to the same session to keep working, or aborts the goal when a wall stops it. A send in a goal session replaces the whole goal and keeps the history. Set profile on start or send to run the subagent with that model profile; omit it on start to inherit this session's profile, or pass an empty string for the default model. ";
    assert_eq!(
        delegate_task_description(None),
        format!(
            "{base}The subagent's final text is its notice. The result arrives after your turn. Recursion, scheduling and talking to the user stay with you."
        )
    );
    assert_eq!(
        delegate_task_description(Some(&["deep".to_owned(), "flash".to_owned()])),
        format!(
            "{base} Model profiles available for the profile field: deep, flash.The subagent's final text is its notice. The result arrives after your turn. Recursion, scheduling and talking to the user stay with you."
        )
    );
    assert_eq!(
        delegate_task_description_with(None, false),
        format!(
            "{base}The subagent's final text is its notice. Only the calling routine sees this session. Use tail to read the tagged result. Recursion, scheduling and talking to the user stay with you."
        )
    );
    let schema = delegate_task_schema();
    assert_eq!(
        schema["properties"]["action"]["enum"],
        json!(["start", "send", "tail", "list", "finish"])
    );
    assert_eq!(schema["required"], json!(["action"]));
    assert_eq!(schema["properties"]["prompt"]["maxLength"], json!(10_000));
    assert_eq!(schema["properties"]["context"]["maxLength"], json!(10_000));
    let system = kou::subagents::DELEGATION_SYSTEM;
    assert!(system.starts_with("# Your session as a subagent\n"));
    assert!(
        system
            .contains("The text you finish with is the notice that the run that sent you receives")
    );
    assert!(system.contains("A new message in this session continues the same work."));
}
