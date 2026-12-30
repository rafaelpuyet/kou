use futures_util::StreamExt;

use super::*;

fn shared() -> Arc<Shared> {
    Arc::new(Shared {
        state: Mutex::new(State {
            program: None,
            server: None,
            seen: Tokens::default(),
            reported: Tokens::default(),
            commands: Commands::new(),
            replay: None,
            closed: false,
            stopped: false,
            session_id: "session".to_owned(),
            asking: None,
            asked: 0,
            muted: false,
            notice: String::new(),
        }),
        events: Arc::new(EventQueue::new()),
    })
}

fn chunk(text: &str) -> Value {
    json!({
        "sessionUpdate": "agent_message_chunk",
        "messageId": "message",
        "content": { "text": text }
    })
}

fn usage() -> Value {
    json!({
        "sessionUpdate": "usage_update",
        "_meta": { "antigravity": { "turnUsage": {
            "inputTokens": 50, "outputTokens": 5,
            "cachedReadTokens": 0, "cachedWriteTokens": 0, "thoughtTokens": 1
        } } }
    })
}

#[tokio::test]
async fn an_uncounted_notice_from_the_client_is_a_failure() {
    let shared = shared();
    shared.update(&chunk("⚠ Words of another version. raw detail"));
    shared.finish(FinishReason::Stop);
    let mut stream = shared.events.read();
    let item = stream.next().await.expect("events");
    assert!(
        matches!(&item, Err(error) if error.message == "Antigravity could not answer."),
        "{item:?}"
    );
}

#[tokio::test]
async fn a_warning_with_counted_tokens_is_part_of_the_answer() {
    let shared = shared();
    shared.update(&chunk("⚠ Careful with that"));
    shared.update(&usage());
    shared.finish(FinishReason::Stop);
    let mut stream = shared.events.read();
    let item = stream.next().await.expect("events");
    assert!(
        matches!(&item, Ok(NativeEvent::Text(text)) if text.contains("Careful with that")),
        "{item:?}"
    );
}
