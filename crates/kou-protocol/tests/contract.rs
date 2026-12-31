// Protocol contract: shapes exchanged with the clients round-trip, requests reject unknown
// fields, and the version comparison matches the published feed.
use kou_protocol::*;
use serde_json::json;

fn round_trip<T>(value: serde_json::Value) -> serde_json::Value
where
    T: serde::de::DeserializeOwned + serde::Serialize,
{
    let typed: T = serde_json::from_value(value).expect("deserializes");
    serde_json::to_value(typed).expect("serializes")
}

#[test]
fn requests_reject_unknown_fields_and_responses_tolerate_them() {
    let error = serde_json::from_value::<MessageRequest>(json!({
        "text": "hello",
        "extra": 1
    }));
    assert!(error.is_err(), "a request with an unknown field is refused");

    let ok: MessageRequest =
        serde_json::from_value(json!({ "text": "hello", "sessionId": "work" })).unwrap();
    assert_eq!(ok.session_id.as_deref(), Some("work"));

    // A response keeps reading when the server adds a field the client does not know.
    let session: SessionInfo = serde_json::from_value(json!({
        "id": "s1", "name": "Kou", "default": true,
        "createdAt": "2026-01-01T00:00:00Z", "lastAt": "2026-01-02T00:00:00Z",
        "somethingNew": [1, 2]
    }))
    .unwrap();
    assert!(session.is_default);
}

#[test]
fn a_delivery_id_is_thirty_two_lowercase_hex_or_absent() {
    let good: MessageRequest = serde_json::from_value(json!({
        "text": "hi", "deliveryId": "0123456789abcdef0123456789abcdef"
    }))
    .unwrap();
    assert!(good.delivery_id_is_valid());

    let bad: MessageRequest =
        serde_json::from_value(json!({ "text": "hi", "deliveryId": "ABC" })).unwrap();
    assert!(
        !bad.delivery_id_is_valid(),
        "a malformed id must never select another message"
    );
}

#[test]
fn every_push_event_kind_round_trips_through_the_discriminated_union() {
    let samples = vec![
        json!({"id":1,"kind":"message","at":10,"text":"hi","replyTo":2}),
        json!({"id":2,"kind":"notice","at":11,"text":"retry","code":"routine.retry","params":{"n":2}}),
        json!({"id":3,"kind":"user","at":12,"text":"do it","todo":{"id":"t1","title":"Renew"}}),
        json!({"id":4,"kind":"progress","at":13,"tool":"todo","detail":"added","outcome":"task-created"}),
        json!({"id":5,"kind":"turn-status","at":14,"turnId":"x","state":"running","phase":"tool"}),
        json!({"id":6,"kind":"approval","at":15,"requestId":"r1","text":"send?","expiresAt":99,
               "options":[{"id":"once","text":"Once"},{"id":"always","text":"Always"},{"id":"no","text":"No"}],
               "reasonCode":"tool.ask","args":{"to":"example.com"}}),
        json!({"id":7,"kind":"approval-design","at":16,"requestId":"r1",
               "card":{"html":"<p>x</p>","go":"Go","ok":"Sent","no":"No"}}),
        json!({"id":8,"kind":"approval-done","at":17,"requestId":"r1","side":"always"}),
        json!({"id":9,"kind":"question","at":18,"question":"Which?","options":["a","b"],
               "questions":[{"question":"Which?","options":["a","b"]}]}),
        json!({"id":10,"kind":"view","at":19,"viewId":"v1","title":"Plan","code":"<html/>","format":"html"}),
        json!({"id":11,"kind":"call","at":20,"durationSeconds":60,"turns":[
                {"role":"user","text":"hi","at":30},
                {"role":"tool","text":"searched","tool":"web_search","detail":"2 results","at":31}],
               "ending":"hangup","audio":"ready"}),
        json!({"id":12,"kind":"sessions-changed","at":21}),
        json!({"id":13,"kind":"read","at":22,"through":40}),
        json!({"id":14,"kind":"error","at":23,"code":"rate_limit","message":"slow down",
               "retryable":true,"actions":["retry","model"]}),
        json!({"id":15,"kind":"retry","at":24,"userMessageId":30}),
        json!({"id":16,"kind":"reaction","at":25,"messageId":30,"emoji":"👍"}),
        json!({"id":17,"kind":"subagents","at":26,"active":1,"items":[{"id":"s","name":"Reading"}]}),
        json!({"id":18,"kind":"call-request","at":27,"callId":"c1","reason":"urgent","expiresAt":99,"initiator":"routine"}),
        json!({"id":19,"kind":"call-request-done","at":28,"callId":"c1","answered":false}),
        json!({"id":20,"kind":"call-live","at":29,"callId":"c1"}),
        json!({"id":21,"kind":"handoff","at":30,"handoffId":"h1","message":"confirm","expiresAt":99}),
        json!({"id":22,"kind":"handoff-done","at":31,"handoffId":"h1","status":"confirmed"}),
        json!({"id":23,"kind":"question-done","questionId":9,"answer":"a"}),
    ];
    for sample in samples {
        let typed: PushEvent = serde_json::from_value(sample.clone())
            .unwrap_or_else(|error| panic!("{sample}: {error}"));
        let value = serde_json::to_value(&typed).unwrap();
        assert_eq!(value["kind"], sample["kind"]);
    }
}

#[test]
fn history_rows_round_trip_with_their_iso_timestamps() {
    let rows = vec![
        json!({"id":1,"kind":"user","role":"user","text":"hi","at":"2026-01-01T10:00:00Z"}),
        json!({"id":2,"kind":"message","role":"assistant","text":"hello","at":"2026-01-01T10:00:05Z"}),
        json!({"id":3,"kind":"notice","role":"assistant","text":"retry","at":"2026-01-01T10:00:06Z","code":"model.unavailable"}),
        json!({"id":4,"kind":"progress","role":"tool","text":"ok","at":"2026-01-01T10:00:07Z","tool":"todo","detail":"done"}),
        json!({"id":5,"kind":"view","role":"assistant","text":"","at":"2026-01-01T10:00:08Z",
               "viewId":"v","title":"Plan","code":"<html/>","format":"svg"}),
    ];
    for row in rows {
        let typed: HistoryMessage = serde_json::from_value(row.clone()).expect("history row");
        let value = serde_json::to_value(&typed).unwrap();
        assert_eq!(value["kind"], row["kind"]);
        assert_eq!(value["at"], row["at"]);
    }
}

#[test]
fn update_versions_compare_numerically_ignoring_suffixes() {
    assert_eq!(compare_versions("0.21.0", "0.21.0"), 0);
    assert_eq!(compare_versions("0.21.0", "0.20.9"), 1);
    assert_eq!(compare_versions("v0.9.0", "0.10.0"), -1);
    assert_eq!(compare_versions("1.2.3-beta.1", "1.2.3"), 0);
    assert_eq!(compare_versions("2", "1.9.9"), 1);
}

#[test]
fn an_update_manifest_signs_the_payload_without_its_signature() {
    let manifest = json!({
        "version": "0.21.0",
        "server": {"file": "kou.tgz", "sha256": "a".repeat(64), "size": 10},
        "signature": "c2ln"
    });
    let payload = UpdateManifest::signed_payload(&manifest).unwrap();
    let text = String::from_utf8(payload).unwrap();
    assert!(!text.contains("signature"), "{text}");

    let typed: UpdateManifest = serde_json::from_value(manifest).unwrap();
    assert!(typed.version_is_valid());
    assert!(typed.server.unwrap().is_valid());
}

#[test]
fn a_keyed_provider_id_never_carries_a_separator() {
    let good: KeyedProvider = serde_json::from_value(json!({
        "provider": "work", "baseURL": "https://api.example.com/v1", "apiKey": "k"
    }))
    .unwrap();
    assert!(good.is_valid());

    let bad: KeyedProvider = serde_json::from_value(json!({
        "provider": "work/team", "baseURL": "https://api.example.com/v1", "apiKey": "k"
    }))
    .unwrap();
    assert!(!bad.is_valid());
}

#[test]
fn the_answer_body_accepts_the_four_shapes_the_client_posts() {
    let approval: AnswerRequest =
        serde_json::from_value(json!({"requestId":"r","side":"once"})).unwrap();
    assert!(matches!(approval, AnswerRequest::Approval(_)));

    let answers: AnswerRequest =
        serde_json::from_value(json!({"id":3,"answers":["a","b"]})).unwrap();
    let AnswerRequest::Answers(answers) = answers else {
        panic!("expected answers")
    };
    assert!(answers.is_valid());

    let empty: AnswerRequest = serde_json::from_value(json!({"id":3,"answers":[]})).unwrap();
    let AnswerRequest::Answers(empty) = empty else {
        panic!("expected answers")
    };
    assert!(
        !empty.is_valid(),
        "an answer needs at least one non-blank line"
    );

    let cancelled: AnswerRequest = serde_json::from_value(json!({"id":3,"cancel":true})).unwrap();
    assert!(matches!(cancelled, AnswerRequest::Cancel(_)));

    let question: AnswerRequest = serde_json::from_value(json!({"id":3,"answer":"a"})).unwrap();
    assert!(matches!(question, AnswerRequest::Question(_)));
}

#[test]
fn call_live_events_keep_the_type_tag_the_client_switches_on() {
    let ready = CallLiveServerEvent::Ready {
        listening: true,
        voice_ready: false,
        sample_rate: 16_000,
        frame_ms: 32,
        call_id: Some("c1".to_owned()),
        turns: None,
    };
    let value = serde_json::to_value(ready).unwrap();
    assert_eq!(value["type"], "ready");
    assert_eq!(value["sampleRate"], 16_000);
    assert!(value.get("turns").is_none(), "absent turns stay absent");

    for (event, tag) in [
        (CallLiveServerEvent::Ping, "ping"),
        (CallLiveServerEvent::SpeechStart, "speech-start"),
        (CallLiveServerEvent::Interrupted, "interrupted"),
    ] {
        assert_eq!(serde_json::to_value(event).unwrap()["type"], tag);
    }

    let ndjson: CallNdjsonEvent =
        serde_json::from_value(json!({"type":"audio","format":"wav","data":"AA=="})).unwrap();
    assert!(matches!(ndjson, CallNdjsonEvent::Audio { .. }));
}
