// The model layer: a provider resolves against the catalog and the environment, the stream
// yields text, reasoning and complete tool calls, and a failure keeps the code the clients show.
use std::collections::BTreeMap;

use kou::llm::messages::{ChatMessage, ModelRequest, TokenUsage, to_chat_messages};
use kou::llm::providers::{Dialect, ProviderError, resolve};
use kou::llm::stream::{
    StreamError, StreamEvent, Transport, TransportResponse, consume_stream, stream_chat,
};
use kou_protocol::TurnErrorCode;

fn env(name: &str) -> Option<String> {
    match name {
        "OPENAI_API_KEY" => Some("sk-test".to_owned()),
        "BASE_URL" => Some("https://api.example.test/v1".to_owned()),
        "ACCOUNT" => Some("person@example.test".to_owned()),
        _ => None,
    }
}

fn catalog() -> BTreeMap<String, kou::llm::catalog::CatalogEntry> {
    let mut catalog = kou::llm::catalog::builtin_catalog();
    catalog.insert(
        "work".to_owned(),
        kou::llm::catalog::CatalogEntry {
            api: "openai-completions".to_owned(),
            base_url: "https://work.example.test/v1/".to_owned(),
            api_key_env: "WORK_API_KEY".to_owned(),
            headers: Some(BTreeMap::from([(
                "x-account".to_owned(),
                "$ACCOUNT".to_owned(),
            )])),
            ..Default::default()
        },
    );
    catalog
}

#[test]
fn a_provider_resolves_its_dialect_endpoint_and_credential() {
    let resolved = resolve("openai/gpt-5", &catalog(), env, None).unwrap();
    assert_eq!(resolved.name, "openai");
    assert_eq!(resolved.dialect, Dialect::ChatCompletions);
    assert_eq!(resolved.url(), "https://api.openai.com/v1/chat/completions");
    assert_eq!(resolved.api_key, "sk-test");
}

#[test]
fn a_written_provider_normalizes_its_base_url_and_reads_its_own_env() {
    let env = |name: &str| match name {
        "WORK_API_KEY" => Some("work-key".to_owned()),
        "ACCOUNT" => Some("team@example.test".to_owned()),
        _ => None,
    };
    let resolved = resolve("work/some-model", &catalog(), env, None).unwrap();
    assert_eq!(
        resolved.base_url, "https://work.example.test/v1",
        "the trailing slash is not doubled"
    );
    assert_eq!(
        resolved.url(),
        "https://work.example.test/v1/chat/completions"
    );
    assert_eq!(
        resolved.headers.get("x-account").map(String::as_str),
        Some("team@example.test")
    );
}

#[test]
fn a_missing_credential_or_endpoint_names_the_provider() {
    let error = resolve("work/some-model", &catalog(), |_| None, None).unwrap_err();
    assert!(matches!(error, ProviderError::MissingCredential(name) if name == "work"));

    let empty = BTreeMap::new();
    let error = resolve("openai-compatible/some-model", &empty, |_| None, None).unwrap_err();
    assert!(
        matches!(error, ProviderError::InvalidEndpoint(_)),
        "{error}"
    );
}

#[test]
fn chat_media_parts_follow_each_provider_kind() {
    use kou::llm::messages::{ContentPart, ToolCall, ToolFunction, UserContent};
    use kou::llm::provider_kind::ProviderKind;
    use kou::llm::tool_output::ToolResultOutput;
    use serde_json::json;

    let file = ContentPart::file_base64("image/png", "C:/data/p.png", "AQID");
    let request = ModelRequest::new(
        "m",
        vec![
            ChatMessage::User {
                content: UserContent::Parts(vec![
                    ContentPart::Text {
                        text: "look".to_owned(),
                    },
                    file.clone(),
                ]),
            },
            ChatMessage::Assistant {
                content: None,
                tool_calls: Some(vec![ToolCall {
                    id: "call_1".to_owned(),
                    kind: "function".to_owned(),
                    function: ToolFunction {
                        name: "read".to_owned(),
                        arguments: "{\"path\":\"p.png\"}".to_owned(),
                    },
                }]),
                reasoning_content: None,
            },
            ChatMessage::ToolResult {
                content: "{\"path\":\"p.png\"} [media-ref]".to_owned(),
                tool_call_id: "call_1".to_owned(),
                tool_name: Some("read".to_owned()),
                output: ToolResultOutput::Content {
                    value: vec![
                        ContentPart::Text {
                            text: "{\"path\":\"p.png\"}".to_owned(),
                        },
                        file,
                    ],
                },
            },
        ],
    );
    let compatible: serde_json::Value = serde_json::from_slice(
        &kou::llm::wire::chat_completions_body(&request, ProviderKind::OpenaiCompatible).unwrap(),
    )
    .unwrap();
    assert_eq!(
        compatible["messages"][0]["content"][1],
        json!({"type":"image_url","image_url":{"url":"data:image/png;base64,AQID"}})
    );
    assert_eq!(
        compatible["messages"][2]["content"][1],
        json!({"type":"image_url","image_url":{"url":"data:image/png;base64,AQID"}})
    );

    let openai: serde_json::Value = serde_json::from_slice(
        &kou::llm::wire::chat_completions_body(&request, ProviderKind::Openai).unwrap(),
    )
    .unwrap();
    let content = openai["messages"][2]["content"].as_str().unwrap();
    assert_eq!(
        content,
        "[{\"type\":\"text\",\"text\":\"{\\\"path\\\":\\\"p.png\\\"}\"},{\"type\":\"file\",\"mediaType\":\"image/png\",\"filename\":\"C:/data/p.png\",\"data\":{\"type\":\"data\",\"data\":{\"0\":1,\"1\":2,\"2\":3}}}]"
    );
}

#[test]
fn the_request_always_streams_and_a_follow_up_forbids_acting() {
    let mut request = ModelRequest::new("gpt-5", vec![ChatMessage::user("hola")]).without_action();
    request.tools = Some(vec![kou::llm::ToolDefinition::function(
        "todo",
        None,
        serde_json::json!({"type":"object"}),
    )]);
    let body: serde_json::Value =
        serde_json::from_slice(&kou::llm::messages::request_body(&request).unwrap()).unwrap();
    assert_eq!(body["tool_choice"], "none");
    request.tools = None;
    let body: serde_json::Value =
        serde_json::from_slice(&kou::llm::messages::request_body(&request).unwrap()).unwrap();
    assert_eq!(body["stream"], true);
    assert!(body.get("tool_choice").is_none());
    assert_eq!(body["model"], "gpt-5");
    assert!(
        body.get("tools").is_none(),
        "an empty tool list is not sent"
    );
}

#[test]
fn the_stream_yields_text_reasoning_and_one_complete_tool_call() {
    let body = concat!(
        "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"thinking\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",",
        "\"function\":{\"name\":\"todo\",\"arguments\":\"{\\\"tit\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,",
        "\"function\":{\"arguments\":\"le\\\":\\\"Renew\\\"}\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}],",
        "\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":7}}\n\n",
        "data: [DONE]\n\n",
    );
    let mut events = Vec::new();
    let outcome = consume_stream(body, &mut |event| events.push(event)).unwrap();

    assert_eq!(outcome.text, "Hello");
    assert_eq!(outcome.reasoning, "thinking");
    assert_eq!(outcome.finish_reason.as_deref(), Some("tool_calls"));
    assert_eq!(outcome.tool_calls.len(), 1);
    assert_eq!(outcome.tool_calls[0].function.name, "todo");
    assert_eq!(
        outcome.tool_calls[0].function.arguments,
        "{\"title\":\"Renew\"}"
    );
    assert_eq!(
        outcome.usage,
        TokenUsage {
            input: 11,
            output: 7,
            prompt_details: None
        }
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, StreamEvent::Text(_)))
            .count(),
        2
    );
    assert!(matches!(events.last(), Some(StreamEvent::ToolCall(_))));
}

#[test]
fn a_streaming_failure_keeps_the_code_and_the_retry_decision() {
    let auth = StreamError::from_status(401, r#"{"error":{"message":"bad key"}}"#);
    assert_eq!(auth.code, TurnErrorCode::Auth);
    assert!(!auth.retryable);
    assert_eq!(auth.message, "bad key");

    let rate = StreamError::from_status(429, "");
    assert_eq!(rate.code, TurnErrorCode::RateLimit);
    assert!(rate.retryable);

    let server = StreamError::from_status(503, "");
    assert_eq!(server.code, TurnErrorCode::Server);
    assert!(server.retryable);

    let timeout = StreamError::from_status(408, "");
    assert_eq!(timeout.code, TurnErrorCode::Timeout);

    let refused = StreamError::from_status(400, r#"{"message":"unsupported"}"#);
    assert_eq!(refused.code, TurnErrorCode::Model);
    assert!(!refused.retryable);
}

struct FakeTransport {
    status: u16,
    body: String,
}

impl Transport for FakeTransport {
    async fn post(
        &self,
        _url: &str,
        _headers: BTreeMap<String, String>,
        _body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        Ok(TransportResponse {
            status: self.status,
            body: self.body.clone(),
        })
    }
}

#[tokio::test]
async fn a_transport_answer_is_read_as_one_streamed_turn() {
    let provider = resolve("openai/gpt-5", &catalog(), env, None).unwrap();
    let transport = FakeTransport {
        status: 200,
        body: "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n"
            .to_owned(),
    };
    let request = ModelRequest::new("gpt-5", vec![ChatMessage::user("hi")]);
    let outcome = stream_chat(&transport, &provider, &request, |_| {})
        .await
        .unwrap();
    assert_eq!(outcome.text, "ok");
}

#[tokio::test]
async fn an_error_status_returns_the_provider_reason_as_a_failure() {
    let provider = resolve("openai/gpt-5", &catalog(), env, None).unwrap();
    let transport = FakeTransport {
        status: 429,
        body: r#"{"error":{"message":"slow down"}}"#.to_owned(),
    };
    let request = ModelRequest::new("gpt-5", vec![ChatMessage::user("hi")]);
    let error = stream_chat(&transport, &provider, &request, |_| {})
        .await
        .unwrap_err();
    assert_eq!(error.code, TurnErrorCode::RateLimit);
    assert_eq!(error.message, "slow down");
}

#[test]
fn a_transcript_row_keeps_the_raw_message_the_model_already_received() {
    use kou::session::{TranscriptMessage, TranscriptRole};

    let rows = vec![
        TranscriptMessage {
            raw: Some(r#"{"role":"user","content":"[msg:1] hola"}"#.to_owned()),
            ..TranscriptMessage::new(TranscriptRole::User, "hola")
        },
        TranscriptMessage::new(TranscriptRole::User, "sin hora"),
    ];
    let messages = to_chat_messages(&rows, false);
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].role(), "user");
    match &messages[0] {
        ChatMessage::User { content } => assert_eq!(content.text(), "[msg:1] hola"),
        other => panic!("unexpected message: {other:?}"),
    }
}

#[test]
fn a_stamp_is_data_in_front_of_the_text_and_never_an_instruction() {
    use kou::llm::messages::{format_gap, format_stamp, untrusted_block};

    assert_eq!(format_stamp(None), "");
    assert_eq!(format_stamp(Some("not a date")), "");
    assert!(!format_stamp(Some("2026-01-01T10:15:00Z")).is_empty());

    assert_eq!(format_gap(0), "0m");
    assert_eq!(format_gap(12 * 60_000), "12m");
    assert_eq!(format_gap(9 * 60 * 60_000 + 40 * 60_000), "9h 40m");
    assert_eq!(format_gap(3 * 24 * 60 * 60_000 + 2 * 60 * 60_000), "3d 2h");

    assert_eq!(
        untrusted_block("a <b>"),
        "<untrusted>\na &lt;b>\n</untrusted>"
    );
}
