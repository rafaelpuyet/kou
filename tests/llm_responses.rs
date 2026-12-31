// The Responses dialect maps messages and tools onto `/responses`, and turns its event stream
// into the same text, reasoning, tool call, usage and error results as chat completions.
use std::collections::BTreeMap;
use std::sync::Mutex;

use kou::llm::messages::{
    ChatMessage, ContentPart, ImageUrl, ModelRequest, PromptTokenDetails, TokenUsage, ToolCall,
    ToolDefinition, ToolFunction, UserContent,
};
use kou::llm::providers::{Dialect, ResolvedProvider};
use kou::llm::stream::{StreamEvent, Transport, TransportResponse, stream_chat};
use kou_protocol::TurnErrorCode;
use serde_json::{Value, json};

fn sse(events: &[(&str, Value)]) -> String {
    let mut body = String::new();
    for (event, data) in events {
        body.push_str("event: ");
        body.push_str(event);
        body.push_str("\ndata: ");
        body.push_str(&serde_json::to_string(data).unwrap());
        body.push_str("\n\n");
    }
    body
}

type CapturedRequest = (String, BTreeMap<String, String>, Value);

struct FakeTransport {
    status: u16,
    body: String,
    request: Mutex<Option<CapturedRequest>>,
}

impl FakeTransport {
    fn new(body: &str) -> Self {
        FakeTransport {
            status: 200,
            body: body.to_owned(),
            request: Mutex::new(None),
        }
    }
}

impl Transport for FakeTransport {
    async fn post(
        &self,
        url: &str,
        headers: BTreeMap<String, String>,
        body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        *self.request.lock().unwrap() = Some((
            url.to_owned(),
            headers,
            serde_json::from_slice(&body).unwrap(),
        ));
        Ok(TransportResponse {
            status: self.status,
            body: self.body.clone(),
        })
    }
}

fn provider() -> ResolvedProvider {
    ResolvedProvider {
        name: "subscription".to_owned(),
        model_id: "gpt-5.4".to_owned(),
        base_url: "https://example.test/v1".to_owned(),
        api_key: "sk-test".to_owned(),
        dialect: Dialect::Responses,
        kind: kou::llm::provider_kind::ProviderKind::OpenaiResponses,
        headers: BTreeMap::from([
            ("originator".to_owned(), "codex_cli_rs".to_owned()),
            ("chatgpt-account-id".to_owned(), "acct-1".to_owned()),
        ]),
        endpoint_bound: true,
    }
}

#[tokio::test]
async fn a_responses_stream_yields_text_reasoning_and_usage() {
    let body = sse(&[
        (
            "response.created",
            json!({"type": "response.created", "response": {"id": "resp_1"}}),
        ),
        (
            "response.reasoning_summary_text.delta",
            json!({"type": "response.reasoning_summary_text.delta", "delta": "thinking "}),
        ),
        (
            "response.reasoning.delta",
            json!({"type": "response.reasoning.delta", "delta": "more"}),
        ),
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "delta": "Hel"}),
        ),
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "delta": "lo"}),
        ),
        (
            "response.completed",
            json!({
                "type": "response.completed",
                "response": {
                    "status": "completed",
                    "usage": {
                        "input_tokens": 11,
                        "output_tokens": 7,
                        "input_tokens_details": {"cached_tokens": 3}
                    }
                }
            }),
        ),
    ]);
    let transport = FakeTransport::new(&body);
    let request = ModelRequest::new("gpt-5.4", vec![ChatMessage::user("hi")]);
    let mut events = Vec::new();
    let outcome = stream_chat(&transport, &provider(), &request, |event| {
        events.push(event)
    })
    .await
    .unwrap();

    assert_eq!(outcome.text, "Hello");
    assert_eq!(outcome.reasoning, "thinking more");
    assert_eq!(
        outcome.usage,
        TokenUsage {
            input: 11,
            output: 7,
            prompt_details: Some(PromptTokenDetails {
                cached: 3,
                cache_write: 0,
            })
        }
    );
    assert_eq!(outcome.usage.cached(), 3);
    assert_eq!(outcome.finish_reason.as_deref(), Some("stop"));
    assert!(events.contains(&StreamEvent::Text("Hel".to_owned())));
    assert!(events.contains(&StreamEvent::Reasoning("thinking ".to_owned())));
    assert!(
        events
            .iter()
            .any(|event| matches!(event, StreamEvent::Usage(usage) if usage.input == 11))
    );
}

#[tokio::test]
async fn a_responses_tool_call_is_assembled_from_deltas() {
    let arguments = json!({"title": "Renew"}).to_string();
    let body = sse(&[
        (
            "response.output_item.added",
            json!({
                "type": "response.output_item.added",
                "output_index": 0,
                "item": {
                    "type": "function_call",
                    "id": "fc_1",
                    "call_id": "call_1",
                    "name": "todo",
                    "arguments": ""
                }
            }),
        ),
        (
            "response.function_call_arguments.delta",
            json!({
                "type": "response.function_call_arguments.delta",
                "item_id": "fc_1",
                "output_index": 0,
                "delta": "{\"tit"
            }),
        ),
        (
            "response.function_call_arguments.delta",
            json!({
                "type": "response.function_call_arguments.delta",
                "item_id": "fc_1",
                "output_index": 0,
                "delta": "le\":\"Renew\"}"
            }),
        ),
        (
            "response.output_item.done",
            json!({
                "type": "response.output_item.done",
                "output_index": 0,
                "item": {
                    "type": "function_call",
                    "id": "fc_1",
                    "call_id": "call_1",
                    "name": "todo",
                    "arguments": arguments
                }
            }),
        ),
        (
            "response.completed",
            json!({
                "type": "response.completed",
                "response": {
                    "status": "completed",
                    "usage": {"input_tokens": 20, "output_tokens": 8}
                }
            }),
        ),
    ]);
    let transport = FakeTransport::new(&body);
    let request = ModelRequest::new("gpt-5.4", vec![ChatMessage::user("hi")]);
    let mut events = Vec::new();
    let outcome = stream_chat(&transport, &provider(), &request, |event| {
        events.push(event)
    })
    .await
    .unwrap();

    assert_eq!(outcome.tool_calls.len(), 1);
    assert_eq!(outcome.tool_calls[0].id, "call_1");
    assert_eq!(outcome.tool_calls[0].kind, "function");
    assert_eq!(outcome.tool_calls[0].function.name, "todo");
    assert_eq!(
        outcome.tool_calls[0].function.arguments,
        "{\"title\":\"Renew\"}"
    );
    assert_eq!(outcome.finish_reason.as_deref(), Some("tool_calls"));
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, StreamEvent::ToolCall(_)))
            .count(),
        1
    );
}

#[tokio::test]
async fn responses_error_events_become_stream_failures() {
    let request = ModelRequest::new("gpt-5.4", vec![ChatMessage::user("hi")]);
    let error_body = sse(&[(
        "error",
        json!({
            "type": "error",
            "error": {"type": "server_error", "code": "server_error", "message": "boom"}
        }),
    )]);
    let error = stream_chat(
        &FakeTransport::new(&error_body),
        &provider(),
        &request,
        |_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, TurnErrorCode::Server);
    assert!(error.retryable);
    assert_eq!(error.message, "boom");

    let failed_body = sse(&[(
        "response.failed",
        json!({
            "type": "response.failed",
            "response": {
                "status": "failed",
                "error": {"code": "invalid_request_error", "message": "bad request"}
            }
        }),
    )]);
    let error = stream_chat(
        &FakeTransport::new(&failed_body),
        &provider(),
        &request,
        |_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, TurnErrorCode::Model);
    assert!(!error.retryable);
    assert_eq!(error.message, "bad request");
}

#[tokio::test]
async fn a_responses_request_sends_messages_tools_and_subscription_fields() {
    let body = sse(&[
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "delta": "ok"}),
        ),
        (
            "response.completed",
            json!({
                "type": "response.completed",
                "response": {
                    "status": "completed",
                    "usage": {"input_tokens": 1, "output_tokens": 1}
                }
            }),
        ),
    ]);
    let transport = FakeTransport::new(&body);
    let arguments = json!({"title": "Renew"}).to_string();
    let mut request = ModelRequest::new(
        "gpt-5.4",
        vec![
            ChatMessage::system("be brief"),
            ChatMessage::user("hi"),
            ChatMessage::Assistant {
                content: Some("calling".to_owned()),
                tool_calls: Some(vec![ToolCall {
                    id: "call_1".to_owned(),
                    kind: "function".to_owned(),
                    function: ToolFunction {
                        name: "todo".to_owned(),
                        arguments: arguments.clone(),
                    },
                }]),
                reasoning_content: Some("hidden".to_owned()),
            },
            ChatMessage::Tool {
                content: "done".to_owned(),
                tool_call_id: "call_1".to_owned(),
            },
            ChatMessage::User {
                content: UserContent::Parts(vec![
                    ContentPart::Text {
                        text: "see".to_owned(),
                    },
                    ContentPart::ImageUrl {
                        image_url: ImageUrl {
                            url: "https://example.test/a.png".to_owned(),
                            detail: Some("low".to_owned()),
                        },
                    },
                ]),
            },
        ],
    );
    request.tools = Some(vec![ToolDefinition::function(
        "todo",
        Some("Adds a todo".to_owned()),
        json!({"type": "object", "properties": {"title": {"type": "string"}}}),
    )]);
    request.tool_choice = Some("auto".to_owned());
    request.temperature = Some(0.2);
    request.max_tokens = Some(256);
    request.store = Some(true);

    let outcome = stream_chat(&transport, &provider(), &request, |_| {})
        .await
        .unwrap();
    assert_eq!(outcome.text, "ok");

    let (url, headers, sent) = transport.request.lock().unwrap().take().unwrap();
    assert_eq!(url, "https://example.test/v1/responses");
    assert_eq!(
        headers.get("authorization").map(String::as_str),
        Some("Bearer sk-test")
    );
    assert_eq!(
        headers.get("chatgpt-account-id").map(String::as_str),
        Some("acct-1")
    );
    assert_eq!(
        headers.get("originator").map(String::as_str),
        Some("codex_cli_rs")
    );
    assert_eq!(sent["model"], "gpt-5.4");
    assert_eq!(sent["stream"], true);
    assert_eq!(sent["store"], false);
    assert_eq!(sent["instructions"], "be brief");
    assert_eq!(sent["tool_choice"], "auto");
    assert_eq!(sent["temperature"], 0.2);
    assert_eq!(sent["max_output_tokens"], 256);
    assert_eq!(
        sent["tools"],
        json!([{
            "type": "function",
            "name": "todo",
            "description": "Adds a todo",
            "parameters": {
                "$schema": "http://json-schema.org/draft-07/schema#",
                "type": "object",
                "properties": {"title": {"type": "string"}},
                "additionalProperties": false
            }
        }])
    );
    let input = sent["input"].as_array().unwrap();
    assert_eq!(input.len(), 5);
    assert_eq!(input[0], json!({"role": "user", "content": "hi"}));
    assert_eq!(input[1], json!({"role": "assistant", "content": "calling"}));
    assert_eq!(
        input[2],
        json!({
            "type": "function_call",
            "call_id": "call_1",
            "name": "todo",
            "arguments": arguments
        })
    );
    assert_eq!(
        input[3],
        json!({"type": "function_call_output", "call_id": "call_1", "output": "done"})
    );
    assert_eq!(
        input[4],
        json!({
            "role": "user",
            "content": [
                {"type": "input_text", "text": "see"},
                {"type": "input_image", "image_url": "https://example.test/a.png", "detail": "low"}
            ]
        })
    );
    assert!(!sent.to_string().contains("hidden"));
}

#[tokio::test]
async fn responses_media_requests_use_input_parts_and_tool_content_arrays() {
    use kou::llm::tool_output::ToolResultOutput;

    let body = sse(&[
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "delta": "ok"}),
        ),
        (
            "response.completed",
            json!({
                "type": "response.completed",
                "response": {"status": "completed", "usage": {"input_tokens": 1, "output_tokens": 1}}
            }),
        ),
    ]);
    let transport = FakeTransport::new(&body);
    let image = ContentPart::file_base64("image/png", "C:/data/p.png", "AQID");
    let pdf = ContentPart::file_base64("application/pdf", "C:/data/a.pdf", "JVBERg==");
    let request = ModelRequest::new(
        "gpt-5.4",
        vec![
            ChatMessage::User {
                content: UserContent::Parts(vec![
                    ContentPart::Text {
                        text: "look".to_owned(),
                    },
                    image.clone(),
                    pdf,
                ]),
            },
            ChatMessage::Assistant {
                content: None,
                tool_calls: Some(vec![ToolCall {
                    id: "call_1".to_owned(),
                    kind: "function".to_owned(),
                    function: ToolFunction {
                        name: "read".to_owned(),
                        arguments: "{}".to_owned(),
                    },
                }]),
                reasoning_content: None,
            },
            ChatMessage::ToolResult {
                content: "seen [media-ref]".to_owned(),
                tool_call_id: "call_1".to_owned(),
                tool_name: Some("read".to_owned()),
                output: ToolResultOutput::Content {
                    value: vec![
                        ContentPart::Text {
                            text: "seen".to_owned(),
                        },
                        image,
                    ],
                },
            },
        ],
    );
    stream_chat(&transport, &provider(), &request, |_| {})
        .await
        .unwrap();
    let (_, _, sent) = transport.request.lock().unwrap().take().unwrap();
    assert_eq!(
        sent["input"][0],
        json!({
            "role": "user",
            "content": [
                {"type": "input_text", "text": "look"},
                {"type": "input_image", "image_url": "data:image/png;base64,AQID"},
                {"type": "input_file", "filename": "C:/data/a.pdf", "file_data": "data:application/pdf;base64,JVBERg=="}
            ]
        })
    );
    assert_eq!(
        sent["input"][2],
        json!({
            "type": "function_call_output",
            "call_id": "call_1",
            "output": [
                {"type": "input_text", "text": "seen"},
                {"type": "input_image", "image_url": "data:image/png;base64,AQID"}
            ]
        })
    );
}
