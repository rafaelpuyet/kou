//! Call invitations and live openings publish feed events and phone notifications.
#[path = "gateway_support.rs"]
mod support;

use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use kou::gateway::call::{CallInfo, InviteRequest, routes::configure_invites};
use kou::gateway::push::notify::{NotifyService, PlainTestSealer};
use kou_protocol::{InitiatorKind, NoticeCode, PushEvent};
use serde_json::Value;
use support::{FakeRelay, RelayCall, new_rig};

fn public_key() -> String {
    "BPfToK1FpXjXzmEhRCWbYUaJ2BEyCzqBBJx2f-JFpV32kTzJn7wZapJwcjQ5pWYk_Wi3C0SjJLM3pCaKSm630W4"
        .to_owned()
}

async fn wait_wake(relay: &Arc<FakeRelay>, kind: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let found = relay.calls().into_iter().find_map(|call| match call {
            RelayCall::Wake { boxed, .. } => {
                let plain = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(boxed)
                    .ok()?;
                let payload: Value = serde_json::from_slice(&plain).ok()?;
                (payload["kind"] == kind).then_some(payload)
            }
            _ => None,
        });
        if let Some(payload) = found {
            return payload;
        }
        assert!(Instant::now() < deadline, "no {kind} notification was sent");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn invite_answer_and_call_open_publish_events_and_notifications() {
    let rig = new_rig(None, None);
    let relay = FakeRelay::new();
    let service = Arc::new(NotifyService::with_transport(
        rig.dir.path(),
        rig.state.devices.clone(),
        "http://relay.test",
        relay.clone(),
        Arc::new(PlainTestSealer),
    ));
    assert!(service.register(&rig.token, "fcm-1", &public_key()).await);
    rig.state.push_runtime().set_notify(service);
    configure_invites(&rig.state);
    let invites = rig.state.calls.invites().clone();
    invites.set_timeout(Duration::from_secs(5));

    let waiter = {
        let invites = invites.clone();
        tokio::spawn(async move {
            invites
                .request(
                    InviteRequest::new("Decision due", "agent")
                        .with_context("Bring the date")
                        .with_session("chat-1"),
                )
                .await
        })
    };
    let deadline = Instant::now() + Duration::from_secs(3);
    while !invites.is_ringing_any() {
        assert!(Instant::now() < deadline, "invite did not start ringing");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let request = rig
        .events
        .since(0, 50)
        .unwrap()
        .into_iter()
        .find_map(|event| match event {
            PushEvent::CallRequest(request) => Some(request),
            _ => None,
        })
        .expect("call-request event");
    assert!(request.call_id.starts_with("call-"));
    assert_eq!(request.session_id.as_deref(), Some("chat-1"));
    assert_eq!(request.reason, "Decision due");
    assert_eq!(request.initiator, "agent");
    assert_eq!(request.initiator_kind, Some(InitiatorKind::Agent));
    assert_eq!(request.initiator_title.as_deref(), Some("Kou"));
    assert!(request.expires_at > 0);
    let notice = rig
        .events
        .since(0, 50)
        .unwrap()
        .into_iter()
        .find_map(|event| match event {
            PushEvent::Notice(notice) if notice.code == Some(NoticeCode::CallStarted) => {
                Some(notice)
            }
            _ => None,
        })
        .expect("call.started notice");
    assert_eq!(notice.text, "[call started by Kou] Decision due");
    assert_eq!(notice.session_id.as_deref(), Some("chat-1"));
    let params = notice.params.expect("notice params");
    assert_eq!(
        params.get("origin"),
        Some(&kou_protocol::TextParam::Text("Kou".into()))
    );
    assert_eq!(
        params.get("initiatorTitle"),
        Some(&kou_protocol::TextParam::Text("Kou".into()))
    );
    assert_eq!(
        params.get("reason"),
        Some(&kou_protocol::TextParam::Text("Decision due".into()))
    );

    let pushed = wait_wake(&relay, "call-request").await;
    assert_eq!(pushed["body"], "Decision due");
    assert_eq!(pushed["callId"], request.call_id);
    assert_eq!(pushed["sessionId"], "chat-1");
    assert_eq!(pushed["reason"], "Decision due");
    assert_eq!(pushed["initiatorKind"], "agent");
    assert_eq!(pushed["initiatorTitle"], "Kou");
    assert_eq!(pushed["expiresAt"], request.expires_at);
    assert_eq!(pushed["name"], "Home");

    let identity = rig.state.calls.take_invite(&request.call_id).unwrap();
    let done = rig
        .events
        .since(0, 50)
        .unwrap()
        .into_iter()
        .find_map(|event| match event {
            PushEvent::CallRequestDone(done) if done.call_id == request.call_id => Some(done),
            _ => None,
        })
        .expect("call-request-done event");
    assert!(done.answered);
    assert_eq!(done.session_id.as_deref(), Some("chat-1"));
    let ended = wait_wake(&relay, "call-request-done").await;
    assert_eq!(ended["body"], "Call ended");
    assert_eq!(ended["callId"], request.call_id);
    assert_eq!(ended["sessionId"], "chat-1");

    rig.state
        .calls
        .begin_invited(
            rig.state.call_pipeline.as_ref(),
            CallInfo {
                id: request.call_id.clone(),
                device: "phone-1".to_owned(),
                session_id: Some("chat-1".to_owned()),
            },
            true,
            &identity,
        )
        .expect("call opens");
    let live = rig
        .events
        .since(0, 50)
        .unwrap()
        .into_iter()
        .find_map(|event| match event {
            PushEvent::CallLive(live) => Some(live),
            _ => None,
        })
        .expect("call-live event");
    assert_eq!(live.call_id, request.call_id);
    assert_eq!(live.session_id.as_deref(), Some("chat-1"));
    rig.state.calls.hang_up_invite(&request.call_id);
    assert!(waiter.await.unwrap().answered);
}
