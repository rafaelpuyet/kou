//! Ringing invitations: expiry, single answer and push events in the permanent feed.
use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use kou::gateway::call::{CallInvites, InviteRequest, routes::configure_invites};
use kou::gateway::event_store::EventStore;
use kou::gateway::{CallRegistry, DefaultCallPipeline, GatewayState, TicketStore};
use kou_protocol::PushEvent;

const TOKEN: &str = "device-token";

fn state(dir: std::path::PathBuf, events: Arc<EventStore>) -> Arc<GatewayState> {
    Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: None,
        devices: Arc::new(HashSet::from([TOKEN.to_owned()])),
        tickets: TicketStore::default(),
        host_admin_token: None,
        pairing: None,
        device_admin: None,
        events: Some(events),
        sessions: None,
        model_profiles: Vec::new(),
        turn_runner: None,
        data_dir: Some(dir),
        cwd: None,
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    })
}

#[tokio::test]
async fn invites_ring_expire_publish_push_events_and_answer_once() {
    let dir = tempfile::tempdir().unwrap();
    let events = Arc::new(EventStore::in_memory().unwrap());
    let state = state(dir.path().to_path_buf(), events.clone());
    configure_invites(&state);
    let invites: Arc<CallInvites> = state.calls.invites().clone();
    invites.set_timeout(Duration::from_millis(120));

    let first_invites = invites.clone();
    let waiter = tokio::spawn(async move {
        first_invites
            .request(
                InviteRequest::new("Decision due", "agent")
                    .with_context("Bring the date")
                    .with_session("chat-1"),
            )
            .await
    });
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if invites.is_ringing_any() {
            break;
        }
        assert!(Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(state.calls.status(TOKEN).ringing);
    assert!(!state.calls.status(TOKEN).busy);
    assert!(state.calls.status(TOKEN).available);
    let busy = invites.request(InviteRequest::new("Again", "user")).await;
    assert!(!busy.answered);
    assert_eq!(
        busy.reason.as_deref(),
        Some("There is already an in-app call.")
    );
    let result = waiter.await.unwrap();
    assert!(!result.answered);
    assert_eq!(result.reason.as_deref(), Some("No device answered."));
    let call_id = result.id.clone().unwrap();
    let push_events = events.since(0, 50).unwrap();
    assert!(push_events.iter().any(|event| matches!(event,
        PushEvent::CallRequest(request) if request.call_id == call_id
            && request.reason == "Decision due"
            && request.session_id.as_deref() == Some("chat-1")
            && request.initiator_title.as_deref() == Some("Kou"))));
    assert!(push_events.iter().any(|event| matches!(event,
        PushEvent::CallRequestDone(done) if done.call_id == call_id && !done.answered)));
    let db = rusqlite::Connection::open(dir.path().join("kou.db")).unwrap();
    let (ended, duration): (Option<i64>, Option<i64>) = db
        .query_row(
            "SELECT ended_at, duration_ms FROM calls WHERE id = ?1",
            [&call_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert!(ended.is_some());
    assert_eq!(duration, Some(0));

    invites.set_timeout(Duration::from_secs(5));
    let second_invites = invites.clone();
    let waiter = tokio::spawn(async move {
        second_invites
            .request(InviteRequest::new("Now", "agent"))
            .await
    });
    while !invites.is_ringing_any() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let request_event = events
        .since(0, 50)
        .unwrap()
        .into_iter()
        .rev()
        .find_map(|event| match event {
            PushEvent::CallRequest(request) if request.call_id != call_id => Some(request),
            _ => None,
        })
        .unwrap();
    let identity = state.calls.take_invite(&request_event.call_id).unwrap();
    assert_eq!(identity.initiator, "agent");
    assert!(identity.context.unwrap_or_default().contains("Now"));
    let busy = invites.request(InviteRequest::new("Later", "user")).await;
    assert_eq!(
        busy.reason.as_deref(),
        Some("There is already an in-app call.")
    );
    assert!(!waiter.is_finished(), "whoever calls waits for the end");
    state.calls.hang_up_invite(&request_event.call_id);
    let result = waiter.await.unwrap();
    assert!(result.answered);
    assert_eq!(result.id.as_deref(), Some(request_event.call_id.as_str()));
    assert!(events.since(0, 50).unwrap().iter().any(|event| matches!(event,
        PushEvent::CallRequestDone(done) if done.call_id == request_event.call_id && done.answered)));
}
