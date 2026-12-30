// Official clients over the gateway and their streaming accounting.
mod native_support;

use std::collections::HashSet;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use kou::app::models::ModelsSubsystem;
use kou::app::models::clients as client_handlers;
use kou::config::Config;
use kou::config::model_profiles::normalize_model_profiles;
use kou::gateway::{CallRegistry, DefaultCallPipeline, GatewayState, TicketStore, build_router};
use kou::llm::messages::{ChatMessage, ModelRequest, ToolCall, ToolDefinition, ToolFunction};
use kou::llm::native::{NativeClientId, replace_clients};
use kou_protocol::OfficialClientPatch;
use native_support::*;
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;
#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn official_client_routes_serve_status_limits_and_toggle_without_account_details() {
    let _guard = FLOW_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    clear_model_env();
    let dir = TempDir::new().unwrap();
    let (claude, _claude_state) = FakeClient::new(NativeClientId::Claude, "Example claude");
    let (chatgpt, chatgpt_state) = FakeClient::new(NativeClientId::Chatgpt, "Example chatgpt");
    let previous = replace_clients(vec![claude.clone(), chatgpt.clone()]);
    let token = "secret-token";
    let state = Arc::new(GatewayState {
        version: "0.21.0".to_owned(),
        min_android_version_code: 1055,
        instance_id: "instance-1".to_owned(),
        instance_name: None,
        devices: Arc::new(HashSet::from([token.to_owned()])),
        tickets: TicketStore::default(),
        host_admin_token: None,
        pairing: None,
        device_admin: None,
        events: None,
        sessions: None,
        model_profiles: Vec::new(),
        turn_runner: None,
        data_dir: Some(dir.path().to_path_buf()),
        cwd: Some(dir.path().to_path_buf()),
        google: None,
        setup: None,
        call_pipeline: Arc::new(DefaultCallPipeline),
        calls: Arc::new(CallRegistry::new()),
    });

    let call = |method: &'static str, uri: String, body: Option<Value>, authorized: bool| {
        let state = state.clone();
        async move {
            let mut builder = Request::builder().method(method).uri(uri);
            if authorized {
                builder = builder.header("authorization", format!("Bearer {token}"));
            }
            builder = builder.header("content-type", "application/json");
            let response = build_router(state)
                .oneshot(
                    builder
                        .body(Body::from(
                            body.map(|value| value.to_string()).unwrap_or_default(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            (
                status,
                serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null),
            )
        }
    };

    let (status, _) = call("GET", "/clients".to_owned(), None, false).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, body) = call("GET", "/clients".to_owned(), None, true).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({"clients": [
            {"id":"claude","label":"Example claude","installed":true,"signedIn":true,"version":"1.0.0","enabled":false},
            {"id":"chatgpt","label":"Example chatgpt","installed":true,"signedIn":true,"version":"1.0.0","enabled":false}
        ]})
    );
    let (_, body) = call("GET", "/clients/limits".to_owned(), None, true).await;
    assert_eq!(
        body,
        json!({"clients": []}),
        "a plan that is off is not asked"
    );
    let (status, body) = call(
        "PUT",
        "/clients/chatgpt".to_owned(),
        Some(json!({"enabled": true})),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["enabled"], json!(true));
    chatgpt_state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .signed_in = false;
    let (_, body) = call("GET", "/clients/limits".to_owned(), None, true).await;
    assert_eq!(body, json!({"clients": [{"id":"chatgpt"}]}));
    chatgpt_state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .signed_in = true;
    let (_, body) = call("GET", "/clients/limits".to_owned(), None, true).await;
    assert_eq!(
        body,
        json!({"clients": [{"id":"chatgpt","plan":"pro","windows":[
            {"minutes":300,"usedPercent":42,"resetsAt":"2026-01-01T05:00:00.000Z"}
        ]}]})
    );
    chatgpt_state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .signed_in = false;
    let (status, body) = call(
        "PUT",
        "/clients/chatgpt".to_owned(),
        Some(json!({"enabled": true})),
        true,
    )
    .await;
    assert_eq!(
        (status, body),
        (StatusCode::BAD_REQUEST, json!({"error": "signed_out"}))
    );
    let (status, _) = call(
        "PUT",
        "/clients/other".to_owned(),
        Some(json!({"enabled": true})),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(
        "PUT",
        "/clients/chatgpt".to_owned(),
        Some(json!({"enabled": true, "extra": 1})),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    replace_clients(previous);
    kou::llm::native::access::close_clients(None);
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn native_stream_counts_cached_tokens_and_skips_a_tool_step_that_called_no_model() {
    let _guard = FLOW_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    clear_model_env();
    let dir = TempDir::new().unwrap();
    let (claude, state) = FakeClient::new(NativeClientId::Claude, "Example claude");
    {
        let mut state = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.tool_rounds = 2;
        state.usage = true;
        state.resumable = true;
    }
    let previous = replace_clients(vec![claude.clone()]);
    let path = dir.path();
    client_handlers::change(
        path,
        "claude",
        OfficialClientPatch {
            enabled: Some(true),
        },
        |_| false,
    )
    .await
    .unwrap()
    .unwrap();
    let config = Config {
        data_dir: path.to_string_lossy().into_owned(),
        model_profiles: normalize_model_profiles(Some(&json!({
            "default": { "name": "Default", "primary": { "provider": "claude", "model": "big" } }
        }))),
        ..Config::default()
    };
    let models = ModelsSubsystem::with_cwd(&config, path, path);
    let provider = models.create_provider_for("claude/big").unwrap();
    let tools = vec![ToolDefinition::function(
        "look_up",
        Some("Looks up".to_owned()),
        json!({"type":"object"}),
    )];
    let call = |id: &str| ToolCall {
        id: id.to_owned(),
        kind: "function".to_owned(),
        function: ToolFunction {
            name: "look_up".to_owned(),
            arguments: "{}".to_owned(),
        },
    };
    let request = |messages: Vec<ChatMessage>| {
        let mut request = ModelRequest::new("big", messages);
        request.tools = Some(tools.clone());
        request
    };
    let transport = NeverTransport;
    let usage_ctx = kou::llm::usage::UsageContext {
        data_dir: path.to_path_buf(),
        provider: "claude".to_owned(),
        model_id: "big".to_owned(),
    };
    let scope = kou::llm::usage::UsageScope {
        session_id: Some("session-1".to_owned()),
        ..kou::llm::usage::UsageScope::default()
    };

    let (first, second, third) =
        kou::llm::relay_session::with_provider_session_key("chat:usage", async {
            let first = kou::llm::stream::stream_chat(
                &transport,
                &provider,
                &request(vec![
                    ChatMessage::system("rules"),
                    ChatMessage::user("hello"),
                ]),
                |_| {},
            )
            .await
            .unwrap();
            kou::llm::usage::capture_stream_outcome(&usage_ctx, Some(&scope), &first);
            let second = kou::llm::stream::stream_chat(
                &transport,
                &provider,
                &request(vec![
                    ChatMessage::system("rules"),
                    ChatMessage::user("hello"),
                    ChatMessage::Assistant {
                        content: None,
                        tool_calls: Some(vec![call("call_1")]),
                        reasoning_content: None,
                    },
                    ChatMessage::Tool {
                        content: "found".to_owned(),
                        tool_call_id: "call_1".to_owned(),
                    },
                ]),
                |_| {},
            )
            .await
            .unwrap();
            if !second.same_answer {
                kou::llm::usage::capture_stream_outcome(&usage_ctx, Some(&scope), &second);
            }
            let third = kou::llm::stream::stream_chat(
                &transport,
                &provider,
                &request(vec![
                    ChatMessage::system("rules"),
                    ChatMessage::user("hello"),
                    ChatMessage::Assistant {
                        content: None,
                        tool_calls: Some(vec![call("call_1")]),
                        reasoning_content: None,
                    },
                    ChatMessage::Tool {
                        content: "found".to_owned(),
                        tool_call_id: "call_1".to_owned(),
                    },
                    ChatMessage::Assistant {
                        content: None,
                        tool_calls: Some(vec![call("call_2")]),
                        reasoning_content: None,
                    },
                    ChatMessage::Tool {
                        content: "found".to_owned(),
                        tool_call_id: "call_2".to_owned(),
                    },
                ]),
                |_| {},
            )
            .await
            .unwrap();
            kou::llm::usage::capture_stream_outcome(&usage_ctx, Some(&scope), &third);
            (first, second, third)
        })
        .await;

    assert_eq!(first.tool_calls.len(), 1);
    assert_eq!(first.tool_calls[0].id, "call_1");
    assert!(!first.same_answer);
    assert_eq!(
        (
            first.usage.input,
            first.usage.output,
            first.usage.cached(),
            first.usage.cache_write()
        ),
        (100, 20, 40, 0)
    );
    assert_eq!(second.tool_calls.len(), 1);
    assert_eq!(second.tool_calls[0].id, "call_2");
    assert!(second.same_answer, "no model answered this tool step");
    assert_eq!(third.text, "answer from claude");
    let entries = kou::usage::read_usage_entries(path);
    assert_eq!(entries.len(), 2);
    assert_eq!(
        (
            entries[0].provider.as_str(),
            entries[0].model.as_str(),
            entries[0].input_tokens,
            entries[0].output_tokens,
            entries[0].cache_read_tokens,
            entries[0].outcome == kou::usage::UsageOutcome::Ok
        ),
        ("claude", "big", 100, 20, 40, true)
    );
    {
        let state = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(state.started, 1);
        assert_eq!(state.answered.len(), 2);
    }

    replace_clients(previous);
    kou::llm::native::access::close_clients(None);
}
