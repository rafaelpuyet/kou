// Official clients as models: enabling a plan, resolving its models and running turns through
// Kou's tools, keeping the client open between messages.
mod native_support;

use kou::app::models::ModelsSubsystem;
use kou::app::models::clients as client_handlers;
use kou::config::Config;
use kou::config::model_profiles::normalize_model_profiles;
use kou::llm::messages::{ChatMessage, ModelRequest};
use kou::llm::native::{NativeClientId, replace_clients};
use kou::llm::providers::{Dialect, ResolvedProvider};
use kou::llm::stream::{StreamEvent, stream_chat};
use kou::tools::RunScope;
use kou::util::cancel::{TurnCancelKind, TurnCancellation};
use kou_protocol::{OfficialClientError, OfficialClientPatch};
use native_support::*;
use serde_json::json;
use tempfile::TempDir;
#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn official_clients_enable_list_models_limits_and_answer_through_their_tools() {
    let _guard = FLOW_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    clear_model_env();
    let dir = TempDir::new().unwrap();
    let (claude, claude_state) = FakeClient::new(NativeClientId::Claude, "Example claude");
    let (chatgpt, _chatgpt_state) = FakeClient::new(NativeClientId::Chatgpt, "Example chatgpt");
    let previous = replace_clients(vec![claude.clone(), chatgpt.clone()]);
    let path = dir.path();

    let listed = client_handlers::list(path).await;
    assert_eq!(listed.len(), 2);
    assert!(
        listed
            .iter()
            .all(|client| !client.enabled && client.installed && client.signed_in)
    );

    claude_state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .signed_in = false;
    assert!(matches!(
        client_handlers::change(
            path,
            "claude",
            OfficialClientPatch {
                enabled: Some(true)
            },
            |_| false
        )
        .await,
        Some(Err(OfficialClientError::SignedOut))
    ));
    claude_state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .installed = false;
    assert!(matches!(
        client_handlers::change(
            path,
            "claude",
            OfficialClientPatch {
                enabled: Some(true)
            },
            |_| false
        )
        .await,
        Some(Err(OfficialClientError::NotInstalled))
    ));
    assert!(!path.join("official-clients.json").exists());
    claude_state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .installed = true;
    claude_state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .signed_in = true;
    let changed = client_handlers::change(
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
    assert!(changed.enabled && changed.version.as_deref() == Some("1.0.0"));

    let config = config_with_claude_then_chatgpt(path);
    let models = ModelsSubsystem::with_cwd(&config, path, path);
    models.refresh_capabilities().await;
    let chosen = models.resolve_model();
    assert_eq!(chosen.model_error, None);
    assert_eq!(chosen.context_window_override, 200_000);
    assert_eq!(chosen.capabilities.vision, Some(true));

    let limits = client_handlers::limits(path).await;
    assert_eq!(limits.len(), 1);
    assert_eq!(limits[0].id, "claude");
    assert_eq!(limits[0].plan.as_deref(), Some("pro"));
    let window = &limits[0].windows.as_ref().unwrap()[0];
    assert_eq!(
        (
            window.minutes,
            window.used_percent.as_u64(),
            window.resets_at.as_deref()
        ),
        (Some(300), Some(42), Some("2026-01-01T05:00:00.000Z"))
    );

    let provider = models.create_provider_for("claude/big").unwrap();
    assert_eq!(provider.dialect, Dialect::OfficialClient);
    assert_eq!(
        (provider.name.as_str(), provider.model_id.as_str()),
        ("claude", "big")
    );
    let agent_registry = registry();
    let outcome = say(
        &provider,
        &agent_registry,
        "rules",
        vec![ChatMessage::user("hello")],
        "chat:example",
    )
    .await;
    assert_eq!(outcome.final_text, "answer from claude");
    {
        let state = claude_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(state.started, 1);
        assert_eq!(state.answered.len(), 1);
        assert_eq!(state.answered[0][0].id, "call_1");
        assert_eq!(state.answered[0][0].output.text(), "found");
        assert_eq!(state.closed, 1);
    }
    // Turning the primary client off lets the configured backup answer.
    let changed = client_handlers::change(
        path,
        "chatgpt",
        OfficialClientPatch {
            enabled: Some(true),
        },
        |_| false,
    )
    .await
    .unwrap()
    .unwrap();
    assert!(changed.enabled);
    client_handlers::change(
        path,
        "claude",
        OfficialClientPatch {
            enabled: Some(false),
        },
        |_| false,
    )
    .await
    .unwrap()
    .unwrap();
    let chosen = models.resolve_model();
    assert_eq!(
        chosen.model_error, None,
        "the backup answers for the turned-off client"
    );
    let backup = models.create_provider_for(&chosen.fallback).unwrap();
    assert_eq!(backup.name, "chatgpt");
    let outcome = say(
        &backup,
        &agent_registry,
        "rules",
        vec![ChatMessage::user("hello")],
        "chat:example",
    )
    .await;
    assert_eq!(outcome.final_text, "answer from chatgpt");
    client_handlers::change(
        path,
        "chatgpt",
        OfficialClientPatch {
            enabled: Some(false),
        },
        |_| false,
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        models.resolve_model().model_error.as_deref(),
        Some("Example claude is turned off in this installation")
    );
    assert!(client_handlers::limits(path).await.is_empty());

    replace_clients(previous);
    kou::llm::native::access::close_clients(None);
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn an_open_chat_reuses_its_client_and_a_changed_history_starts_again() {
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
        state.resumable = true;
        state.usage = true;
        state.tool_rounds = 2;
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
    let agent_registry = registry();
    let first = say(
        &provider,
        &agent_registry,
        "rules",
        vec![ChatMessage::user("hello")],
        "chat:one",
    )
    .await;
    assert_eq!(first.final_text, "answer from claude");
    {
        let state = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(state.started, 1);
        assert_eq!(state.answered.len(), 2);
        assert_eq!(state.closed, 0, "the chat keeps its client open");
    }
    let mut history: Vec<ChatMessage> = first.messages.into_iter().skip(1).collect();
    history.push(ChatMessage::user("and now?"));
    let second = say(&provider, &agent_registry, "rules", history, "chat:one").await;
    assert_eq!(second.final_text, "again from claude");
    {
        let state = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(
            state.started, 1,
            "the same client answered the next message"
        );
        assert_eq!(state.resumed, vec![(1, 0)]);
        assert_eq!(state.closed, 0);
    }

    let changed_history = vec![
        ChatMessage::user("a summary"),
        ChatMessage::user("and now?"),
    ];
    let third = say(
        &provider,
        &agent_registry,
        "rules",
        changed_history,
        "chat:one",
    )
    .await;
    assert_eq!(third.final_text, "answer from claude");
    {
        let state = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(state.started, 2);
        assert_eq!(
            state.closed, 1,
            "a conversation that changed is another one"
        );
    }

    replace_clients(previous);
    kou::llm::native::access::close_clients(None);
}

fn official_provider(name: &str) -> ResolvedProvider {
    ResolvedProvider {
        name: name.to_owned(),
        model_id: "big".to_owned(),
        base_url: String::new(),
        api_key: String::new(),
        dialect: Dialect::OfficialClient,
        headers: Default::default(),
        endpoint_bound: false,
        kind: kou::llm::provider_kind::ProviderKind::OpenaiCompatible,
    }
}

fn native_request(text: &[&str], tools: Vec<kou::llm::messages::ToolDefinition>) -> ModelRequest {
    let messages = text.iter().map(|text| ChatMessage::user(*text)).collect();
    let mut request = ModelRequest::new("big", messages);
    request.tools = Some(tools);
    request
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn a_cut_chat_keeps_the_official_client_open_but_other_cuts_close_it() {
    let _guard = FLOW_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    clear_model_env();
    let dir = TempDir::new().unwrap();
    let original = replace_clients(vec![]);
    let tools = registry().definitions(None);
    let provider = official_provider("claude");
    for (key, kind, kept) in [
        ("chat:cut-mid", TurnCancelKind::Superseded, true),
        ("chat:cut-other", TurnCancelKind::Interrupted, false),
        ("worker:cut", TurnCancelKind::Superseded, false),
    ] {
        let (client, state) = FakeClient::new(NativeClientId::Claude, "Example claude");
        {
            let mut state = state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.resumable = true;
            state.hang = true;
            state.tool_rounds = 0;
        }
        replace_clients(vec![client]);
        kou::llm::native::access::save_client_settings(dir.path(), NativeClientId::Claude, true);
        let cancel = TurnCancellation::new();
        let event_cancel = cancel.clone();
        let request = native_request(&["hello"], tools.clone());
        let scope = RunScope {
            cancel: Some(cancel.clone()),
            ..RunScope::default()
        };
        let outcome = kou::tools::with_run_scope(scope, async {
            kou::llm::relay_session::with_provider_session_key(key, async {
                let stream = stream_chat(&NeverTransport, &provider, &request, |event| {
                    if matches!(event, StreamEvent::Text(ref text) if text == "I am writ") {
                        event_cancel.cancel_with_kind(kind, "cut");
                    }
                });
                tokio::pin!(stream);
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => None,
                    result = &mut stream => Some(result),
                }
            })
            .await
        })
        .await;
        assert!(outcome.is_none(), "{key} should be cut while waiting");
        let snapshot = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(snapshot.started, 1, "{key}");
        assert_eq!(snapshot.closed, usize::from(!kept), "{key}");
        assert_eq!(snapshot.interrupts, usize::from(kept), "{key}");
        drop(snapshot);
        if !kept {
            continue;
        }
        let next = native_request(&["hello", "and now?"], tools.clone());
        let mut texts = Vec::new();
        let outcome = kou::llm::relay_session::with_provider_session_key(key, async {
            stream_chat(&NeverTransport, &provider, &next, |event| {
                if let StreamEvent::Text(delta) = event {
                    texts.push(delta);
                }
            })
            .await
        })
        .await
        .unwrap();
        assert_eq!(outcome.text, "again from claude");
        assert_eq!(texts, vec!["again from claude"]);
        let snapshot = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(snapshot.started, 1, "{key}: same conversation");
        assert_eq!(
            snapshot.resumed,
            vec![(1, 0)],
            "{key}: only the new message"
        );
        assert_eq!(snapshot.closed, 0, "{key}");
    }
    replace_clients(original);
    kou::llm::native::access::close_clients(None);
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn a_cut_tool_wait_parks_with_the_call_closed_as_interrupted() {
    let _guard = FLOW_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    clear_model_env();
    let dir = TempDir::new().unwrap();
    let original = replace_clients(vec![]);
    let (client, state) = FakeClient::new(NativeClientId::Claude, "Example claude");
    {
        let mut state = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.resumable = true;
        state.tool_rounds = 1;
    }
    replace_clients(vec![client]);
    kou::llm::native::access::save_client_settings(dir.path(), NativeClientId::Claude, true);
    let provider = official_provider("claude");
    let tools = registry().definitions(None);
    let request = native_request(&["hello"], tools.clone());
    let first = kou::llm::relay_session::with_provider_session_key("chat:wait-cut", async {
        stream_chat(&NeverTransport, &provider, &request, |_| {}).await
    })
    .await
    .unwrap();
    assert_eq!(first.tool_calls.len(), 1);
    assert_eq!(first.tool_calls[0].id, "call_1");
    kou::llm::native::parked::cut_waiting_for_session_key("chat:wait-cut");
    let next = native_request(&["hello", "and now?"], tools);
    let outcome = kou::llm::relay_session::with_provider_session_key("chat:wait-cut", async {
        stream_chat(&NeverTransport, &provider, &next, |_| {}).await
    })
    .await
    .unwrap();
    assert_eq!(outcome.text, "again from claude");
    let snapshot = state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    assert_eq!(snapshot.started, 1);
    assert_eq!(snapshot.closed, 0);
    assert_eq!(snapshot.interrupts, 0);
    assert_eq!(snapshot.resumed, vec![(1, 1)]);
    assert_eq!(snapshot.resumed_results[0][0].id, "call_1");
    assert!(
        snapshot.resumed_results[0][0]
            .output
            .text()
            .contains("[interrupted: it is not known whether this finished]")
    );
    drop(snapshot);
    replace_clients(original);
    kou::llm::native::access::close_clients(None);
}

#[test]
fn native_histories_and_answers_keep_images_and_explain_unshown_files() {
    use kou::llm::messages::{ContentPart, UserContent};
    use kou::llm::native::{
        NativeToolOutput, claude_turns, history_items, output_blocks, tool_answer,
    };
    use kou::llm::tool_output::ToolResultOutput;
    use serde_json::json;

    let image = ContentPart::file_base64("image/png", "p.png", "iVBORw0KGgo");
    let audio = ContentPart::file_base64("audio/wav", "note.wav", "UklGRg==");
    let tool = ChatMessage::ToolResult {
        content: "seen [media-ref]".to_owned(),
        tool_call_id: "call_1".to_owned(),
        tool_name: Some("look".to_owned()),
        output: ToolResultOutput::Content {
            value: vec![
                ContentPart::Text {
                    text: "seen".to_owned(),
                },
                image.clone(),
            ],
        },
    };
    let messages = vec![
        ChatMessage::Assistant {
            content: None,
            tool_calls: Some(vec![kou::llm::messages::ToolCall {
                id: "call_1".to_owned(),
                kind: "function".to_owned(),
                function: kou::llm::messages::ToolFunction {
                    name: "look".to_owned(),
                    arguments: "{}".to_owned(),
                },
            }]),
            reasoning_content: None,
        },
        tool,
        ChatMessage::User {
            content: UserContent::Parts(vec![
                ContentPart::Text {
                    text: "look".to_owned(),
                },
                image,
                audio,
            ]),
        },
    ];
    let turns = claude_turns(&messages, Some(&|name| name.to_owned()));
    let user = turns.last().unwrap();
    let image_block = user
        .content
        .iter()
        .find(|block| block["type"] == json!("image"))
        .unwrap();
    assert_eq!(image_block["source"]["data"], json!("iVBORw0KGgo"));
    assert!(
        user.content.iter().any(|block| block["text"]
            .as_str()
            .is_some_and(|text| text.contains("note.wav"))),
        "{user:?}"
    );
    let result = output_blocks(&ToolResultOutput::Content {
        value: vec![
            ContentPart::Text {
                text: "seen".to_owned(),
            },
            ContentPart::file_base64("image/png", "p.png", "iVBORw0KGgo"),
        ],
    });
    assert_eq!(result[0]["text"], json!("seen"));
    assert_eq!(result[1]["type"], json!("image"));

    let items = history_items(&[messages[2].clone()]);
    assert_eq!(
        items[0],
        json!({
            "type": "message",
            "role": "user",
            "content": [
                {"type": "input_text", "text": "look"},
                {"type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo"},
                {"type": "input_text", "text": "[attached file not shown: note.wav, audio/wav]"}
            ]
        })
    );
    let answer = tool_answer(&NativeToolOutput::Content(vec![
        ContentPart::Text {
            text: "seen".to_owned(),
        },
        ContentPart::file_base64("image/png", "p.png", "iVBORw0KGgo"),
    ]));
    assert_eq!(
        answer,
        json!({
            "success": true,
            "contentItems": [
                {"type": "inputText", "text": "seen"},
                {"type": "inputImage", "imageUrl": "data:image/png;base64,iVBORw0KGgo"}
            ]
        })
    );
}
