//! Pairing, devices and the event feed, end to end: a code pairs once, a token authenticates
//! until it is revoked, and an approval stays open until its outcome arrives.
use std::sync::Arc;

use kou::gateway::devices::{DeviceStore, MAX_DEVICES, PairAttempt, PairOutcome, now_ms};
use kou::gateway::event_store::{EventStore, pending_keys};
use kou_protocol::{ApprovalSide, PublicDevice, PushEvent};

fn store() -> Arc<DeviceStore> {
    Arc::new(DeviceStore::in_memory().unwrap())
}

#[test]
fn a_code_pairs_once_and_only_before_it_expires() {
    let store = store();
    let now = now_ms();
    let code = store.new_pair_code(now).unwrap();
    assert_eq!(code.len(), 8);

    let paired = store
        .redeem(&code, "Phone", None, now, MAX_DEVICES)
        .unwrap();
    let PairOutcome::Paired(paired) = paired else {
        panic!("expected a paired device")
    };
    assert_eq!(paired.device.name, "Phone");
    assert_eq!(paired.token.len(), 64, "32 bytes in hex");

    let again = store
        .redeem(&code, "Phone", None, now, MAX_DEVICES)
        .unwrap();
    assert!(
        matches!(again, PairOutcome::Unknown),
        "a code is spent on use"
    );

    let expired = store.new_pair_code(now).unwrap();
    let later = now + 11 * 60 * 1000;
    assert!(matches!(
        store
            .redeem(&expired, "Phone", None, later, MAX_DEVICES)
            .unwrap(),
        PairOutcome::Unknown
    ));
}

#[test]
fn a_token_authenticates_until_it_is_revoked() {
    let store = store();
    let now = now_ms();
    let code = store.new_pair_code(now).unwrap();
    let PairOutcome::Paired(paired) = store
        .redeem(&code, "Phone", None, now, MAX_DEVICES)
        .unwrap()
    else {
        panic!("expected a paired device")
    };

    let seen = store
        .authenticate(&paired.token, now + 5)
        .unwrap()
        .expect("the token is known");
    assert_eq!(seen.last_seen, Some(now + 5));
    assert!(!seen.revoked);

    assert!(store.revoke(&paired.device.id, now + 6).unwrap());
    assert!(
        store
            .authenticate(&paired.token, now + 7)
            .unwrap()
            .is_none(),
        "revocation applies on the next request"
    );
    assert!(
        !store.revoke(&paired.device.id, now + 8).unwrap(),
        "revoking twice changes nothing"
    );

    let listed = store.list().unwrap();
    assert_eq!(listed.len(), 1);
    assert!(listed[0].revoked);
    let PublicDevice { has_key, .. } = &listed[0];
    assert!(!has_key, "a device without an enrolled key says so");
}

#[test]
fn a_live_device_cannot_enroll_the_same_key_twice_and_the_last_slot_is_honoured() {
    let store = store();
    let now = now_ms();
    let key = kou::gateway::devices::normalize_public_key(Some(
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    ));
    let key = key.expect("32 raw bytes");

    let first = store.new_pair_code(now).unwrap();
    let paired = store
        .redeem(&first, "Phone", Some(&key), now, MAX_DEVICES)
        .unwrap();
    assert!(matches!(paired, PairOutcome::Paired(_)));

    let second = store.new_pair_code(now).unwrap();
    let duplicate = store
        .redeem(&second, "Other", Some(&key), now, MAX_DEVICES)
        .unwrap();
    assert!(matches!(duplicate, PairOutcome::AlreadyLinked));

    let third = store.new_pair_code(now).unwrap();
    let full = store.redeem(&third, "Third", None, now, 1).unwrap();
    assert!(matches!(full, PairOutcome::Full(1)));
}

#[test]
fn repeated_pairing_from_one_address_is_throttled_with_a_retry_window() {
    let store = store();
    let now = now_ms();
    for _ in 0..kou::gateway::devices::MAX_PAIR_ATTEMPTS {
        assert_eq!(
            store.consume_pair_attempt("10.0.0.1", now).unwrap(),
            PairAttempt::Allowed
        );
    }
    let refused = store.consume_pair_attempt("10.0.0.1", now).unwrap();
    let PairAttempt::Refused {
        retry_after_seconds,
    } = refused
    else {
        panic!("expected a refusal")
    };
    assert!(retry_after_seconds > 0 && retry_after_seconds <= 60);

    let other = store.consume_pair_attempt("192.0.2.9", now).unwrap();
    assert_eq!(
        other,
        PairAttempt::Allowed,
        "another address keeps its own budget"
    );
}

#[test]
fn an_enrolled_key_verifies_the_server_challenge() {
    use ed25519_dalek::{Signer, SigningKey};

    let store = store();
    let now = now_ms();
    let signing = SigningKey::from_bytes(&[7u8; 32]);
    let public = base64_standard(signing.verifying_key().as_bytes());

    let code = store.new_pair_code(now).unwrap();
    let PairOutcome::Paired(paired) = store
        .redeem(&code, "Phone", Some(&public), now, MAX_DEVICES)
        .unwrap()
    else {
        panic!("expected a paired device")
    };

    let challenge = "challenge-123";
    let signature = base64_standard(&signing.sign(challenge.as_bytes()).to_bytes());
    assert!(
        store
            .verify_signature(&paired.token, challenge, Some(&signature))
            .unwrap()
    );
    assert!(
        !store
            .verify_signature(&paired.token, "another", Some(&signature))
            .unwrap()
    );
    assert!(
        !store
            .verify_signature(&paired.token, challenge, None)
            .unwrap()
    );
    assert!(
        !store
            .verify_signature("wrong-token", challenge, Some(&signature))
            .unwrap()
    );
}

fn base64_standard(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[test]
fn an_approval_stays_pending_until_its_outcome_arrives() {
    let store = EventStore::in_memory().unwrap();
    let approval: PushEvent = serde_json::from_value(serde_json::json!({
        "id": 1, "kind": "approval", "at": 100, "sessionId": "kou",
        "requestId": "r1", "text": "send?", "expiresAt": 999,
        "options": [{"id": "once", "text": "Once"}]
    }))
    .unwrap();
    store.append(&approval).unwrap();
    assert_eq!(
        pending_keys(&store).unwrap(),
        vec!["approval:r1".to_owned()]
    );

    let done: PushEvent = serde_json::from_value(serde_json::json!({
        "id": 2, "kind": "approval-done", "at": 101, "requestId": "r1", "side": "once"
    }))
    .unwrap();
    store.append(&done).unwrap();
    assert!(
        pending_keys(&store).unwrap().is_empty(),
        "the outcome closes the card"
    );

    let events = store.pending().unwrap();
    assert!(events.is_empty());
    let seen = store.since(0, 10).unwrap();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].id(), 1);
}

#[test]
fn an_outcome_can_be_found_from_the_event_it_answers() {
    let store = EventStore::in_memory().unwrap();
    let message: PushEvent = serde_json::from_value(serde_json::json!({
        "id": 5, "kind": "message", "at": 100, "text": "hi", "sessionId": "kou"
    }))
    .unwrap();
    store.append(&message).unwrap();
    let reaction: PushEvent = serde_json::from_value(serde_json::json!({
        "id": 6, "kind": "reaction", "at": 101, "messageId": 5, "emoji": "👍", "sessionId": "kou"
    }))
    .unwrap();
    store.append(&reaction).unwrap();

    let found = store
        .related("reaction", "5", "kou")
        .unwrap()
        .expect("a reaction points at the message");
    match found {
        PushEvent::Reaction(event) => {
            assert_eq!(event.emoji, "👍");
            assert_eq!(event.message_id, 5);
        }
        other => panic!(
            "expected a reaction, got {}",
            serde_json::to_string(&other).unwrap()
        ),
    }
}

#[test]
fn the_feed_answers_in_order_from_a_cursor_and_the_header_carries_the_epoch() {
    let store = EventStore::in_memory().unwrap();
    for id in 1..=3 {
        let event: PushEvent = serde_json::from_value(serde_json::json!({
            "id": id, "kind": "notice", "at": 100 + id, "text": "note"
        }))
        .unwrap();
        store.append(&event).unwrap();
    }
    let (epoch, _) = store.metadata().unwrap();
    assert!(!epoch.is_empty());
    let page = store.since(1, 2).unwrap();
    assert_eq!(
        page.iter().map(PushEvent::id).collect::<Vec<_>>(),
        vec![2, 3]
    );
    assert_eq!(
        ApprovalSide::Once,
        serde_json::from_value(serde_json::json!("once")).unwrap()
    );
}

#[test]
fn open_turns_close_on_restart_except_checkpointed() {
    let store = EventStore::in_memory().unwrap();
    for (turn_id, session) in [("turn-a", "kou"), ("turn-b", "work")] {
        let started: PushEvent = serde_json::from_value(serde_json::json!({
            "id": 0, "kind": "turn-status", "at": 100, "sessionId": session,
            "turnId": turn_id, "state": "started", "phase": "thinking", "sourceMessage": "push-1"
        }))
        .unwrap();
        store.append_new(started).unwrap();
    }
    let resumable = std::collections::HashSet::from(["turn-b".to_owned()]);
    store.close_restarted_turns(&resumable).unwrap();
    let failed: Vec<_> = store
        .since(0, 20)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::TurnStatus(status) if status.state == kou_protocol::TurnState::Failed => {
                Some((status.turn_id, status.reason))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        failed,
        vec![(
            "turn-a".to_owned(),
            Some("Turn interrupted by server restart".to_owned())
        )]
    );
    let pending: Vec<_> = store
        .pending()
        .unwrap()
        .into_iter()
        .filter_map(|event| match event {
            PushEvent::TurnStatus(status) => Some(status.turn_id),
            _ => None,
        })
        .collect();
    assert_eq!(pending, vec!["turn-b".to_owned()]);
}

#[test]
fn dispatch_pending_tracks_user_messages_until_the_turn_starts() {
    let store = EventStore::in_memory().unwrap();
    let user: PushEvent = serde_json::from_value(serde_json::json!({
        "id": 0, "kind": "user", "at": 100, "sessionId": "kou", "text": "hola"
    }))
    .unwrap();
    let id = store.append_dispatch(user).unwrap();
    let pending = store.pending_dispatch_events().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id(), id);
    let started: PushEvent = serde_json::from_value(serde_json::json!({
        "id": 0, "kind": "turn-status", "at": 101, "sessionId": "kou",
        "turnId": "turn-1", "state": "started", "phase": "thinking",
        "sourceMessage": format!("push-{id}")
    }))
    .unwrap();
    store.append_new(started).unwrap();
    assert!(store.pending_dispatch_events().unwrap().is_empty());
    assert!(store.has_started_turn(&format!("push-{id}")).unwrap());
}
