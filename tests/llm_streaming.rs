// The stream is read as it arrives: a local chunked server proves the first text delta reaches
// the caller while the response is still open, and a frame split across chunks still parses.
use std::collections::BTreeMap;
use std::time::Duration;

use kou::llm::messages::{ChatMessage, ModelRequest};
use kou::llm::providers::{Dialect, ResolvedProvider};
use kou::llm::stream::{HttpTransport, StreamEvent, stream_chat};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

fn chunk(payload: &str) -> String {
    format!("{:x}\r\n{}\r\n", payload.len(), payload)
}

async fn read_request(socket: &mut tokio::net::TcpStream) {
    let mut buffer = Vec::new();
    let mut temp = [0u8; 1024];
    loop {
        let read = match socket.read(&mut temp).await {
            Ok(read) => read,
            Err(_) => return,
        };
        if read == 0 {
            return;
        }
        buffer.extend_from_slice(&temp[..read]);
        let Some(index) = buffer.windows(4).position(|window| window == b"\r\n\r\n") else {
            continue;
        };
        let headers = String::from_utf8_lossy(&buffer[..index]).to_lowercase();
        let length = headers
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .and_then(|value| value.trim().parse::<usize>().ok())
            .unwrap_or(0);
        let mut missing = length.saturating_sub(buffer.len().saturating_sub(index + 4));
        while missing > 0 {
            let read = match socket.read(&mut temp).await {
                Ok(read) => read,
                Err(_) => return,
            };
            if read == 0 {
                return;
            }
            missing = missing.saturating_sub(read);
        }
        return;
    }
}

#[tokio::test]
async fn the_first_text_arrives_before_the_body_finishes_and_split_frames_parse() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (early_tx, early_rx) = oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await;
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\
                  transfer-encoding: chunked\r\nconnection: close\r\n\r\n",
            )
            .await
            .unwrap();
        let first = "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n";
        socket.write_all(chunk(first).as_bytes()).await.unwrap();
        socket.flush().await.unwrap();

        let arrived_early = tokio::time::timeout(Duration::from_secs(5), early_rx)
            .await
            .is_ok();

        let second = "data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\n";
        let split = second.len() / 2;
        socket
            .write_all(chunk(&second[..split]).as_bytes())
            .await
            .unwrap();
        socket.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        socket
            .write_all(chunk(&second[split..]).as_bytes())
            .await
            .unwrap();
        let last = "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n\
                    data: [DONE]\n\n";
        socket.write_all(chunk(last).as_bytes()).await.unwrap();
        socket.write_all(b"0\r\n\r\n").await.unwrap();
        socket.flush().await.unwrap();
        arrived_early
    });

    let provider = ResolvedProvider {
        name: "local".to_owned(),
        model_id: "test-model".to_owned(),
        base_url: format!("http://{addr}/v1"),
        api_key: "sk-test".to_owned(),
        dialect: Dialect::ChatCompletions,
        kind: kou::llm::provider_kind::ProviderKind::OpenaiCompatible,
        headers: BTreeMap::new(),
        endpoint_bound: true,
    };
    let request = ModelRequest::new("test-model", vec![ChatMessage::user("hi")]);
    let transport = HttpTransport::new(reqwest::Client::new());
    let mut early_tx = Some(early_tx);
    let mut events = Vec::new();
    let outcome = tokio::time::timeout(
        Duration::from_secs(10),
        stream_chat(&transport, &provider, &request, |event| {
            if matches!(&event, StreamEvent::Text(text) if text == "Hel")
                && let Some(tx) = early_tx.take()
            {
                let _ = tx.send(());
            }
            events.push(event);
        }),
    )
    .await
    .expect("the stream finished in time")
    .unwrap();

    assert!(
        server.await.unwrap(),
        "the first text delta arrived while the body was still open"
    );
    assert_eq!(outcome.text, "Hello");
    assert_eq!(outcome.finish_reason.as_deref(), Some("stop"));
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, StreamEvent::Text(_)))
            .count(),
        2
    );
}
