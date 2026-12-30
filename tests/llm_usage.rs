// Usage capture into the local ledger, compaction/truncation/request-size limits, media
// capabilities and transcript helpers.
use kou::llm::compaction::{
    apply_compaction, compaction_limit, healthy_window, normalize_window, plan_compaction,
};
use kou::llm::media_learning::{confirm_patch, reject_patch};
use kou::llm::messages::{
    ChatMessage, ContentPart, PromptTokenDetails, TokenUsage, ToolCall, ToolFunction, UserContent,
    clean_spoken_text, to_transcript_message,
};
use kou::llm::model_media::{
    MediaModality, media_modalities_in, modality_for_mime, supports_modality_capability,
    unsupported_modalities,
};
use kou::llm::provider_main::{
    CatalogModel, NO_MODEL_CAPABILITIES, UNKNOWN_MODEL_CAPABILITIES, catalog_models_from_rows,
    model_capabilities,
};
use kou::llm::request_size::{fit_media, media_sizes, refused_for_size, retry_limit};
use kou::llm::stream::StreamError;
use kou::llm::truncation::{
    MAX_TRUNCATION_ATTEMPTS, TRUNCATED_MARKER, TruncationAttempt, next_truncation_budget,
    resolve_truncation,
};
use kou::llm::usage::{
    CapturedTokens, UsageContext, UsageScope, capture_stream_error, capture_token_usage,
    classify_error,
};
use kou::usage::{SummaryOptions, UsageOrigin, UsageOutcome, read_usage_entries, summarize_usage};
use serde_json::json;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;

#[test]
fn usage_capture_persists_attribution_tokens_and_failures() {
    let dir = TempDir::new().unwrap();
    let ctx = UsageContext {
        data_dir: dir.path().to_path_buf(),
        provider: "openai".into(),
        model_id: "gpt-5".into(),
    };
    let chat = UsageScope {
        session_id: Some("chat-1".into()),
        ..UsageScope::default()
    };
    capture_token_usage(
        &ctx,
        Some(&chat),
        &TokenUsage {
            input: 100,
            output: 20,
            prompt_details: Some(PromptTokenDetails {
                cached: 5,
                cache_write: 0,
            }),
        },
    );
    let routine = UsageScope {
        routine_name: Some("daily".into()),
        ..UsageScope::default()
    };
    capture_token_usage(&ctx, Some(&routine), &TokenUsage::default());
    let worker = UsageScope {
        session_id: Some("chat-1".into()),
        worker: true,
        ..UsageScope::default()
    };
    capture_token_usage(&ctx, Some(&worker), &TokenUsage::default());
    let forced = UsageScope {
        forced: Some(UsageOrigin::System),
        session_id: Some("ignored".into()),
        ..UsageScope::default()
    };
    capture_token_usage(&ctx, Some(&forced), &TokenUsage::default());
    let failed = StreamError::from_status(429, r#"{"error":{"message":"slow down"}}"#);
    capture_stream_error(&ctx, Some(&chat), &failed);

    let entries = read_usage_entries(dir.path());
    assert_eq!(entries.len(), 5);
    let first = &entries[0];
    assert_eq!(
        (
            first.origin,
            first.session_id.as_deref(),
            first.routine_name.as_deref(),
            first.input_tokens,
            first.output_tokens,
            first.cache_read_tokens,
            first.outcome,
            first.day.as_str()
        ),
        (
            UsageOrigin::Chat,
            Some("chat-1"),
            None,
            100,
            20,
            5,
            UsageOutcome::Ok,
            kou::usage::local_day_now().as_str()
        )
    );
    assert_eq!(
        (entries[1].origin, entries[1].routine_name.as_deref()),
        (UsageOrigin::Routine, Some("daily"))
    );
    assert_eq!(
        (entries[2].origin, entries[2].session_id.as_deref()),
        (UsageOrigin::Subagent, None)
    );
    assert_eq!(
        (entries[3].origin, entries[3].session_id.as_deref()),
        (UsageOrigin::System, None)
    );
    assert_eq!(
        (entries[4].outcome, entries[4].error_class.as_deref()),
        (UsageOutcome::Error, Some("rate_limit"))
    );
    assert_eq!(classify_error(&StreamError::from_status(401, "")), "auth");
    assert_eq!(
        classify_error(&StreamError::from_status(503, "")),
        "unknown"
    );
    let raw = CapturedTokens::from_raw(&json!({
        "inputTokens": {"total": 30, "noCache": 20, "cacheRead": 8, "cacheWrite": 2},
        "outputTokens": {"total": 4}
    }));
    assert_eq!(
        (
            raw.input_tokens,
            raw.output_tokens,
            raw.cache_read_tokens,
            raw.cache_write_tokens
        ),
        (30, 4, 8, 2)
    );
    let summary = summarize_usage(dir.path(), 0, &SummaryOptions::default());
    assert_eq!(
        (
            summary.totals.requests,
            summary.totals.ok,
            summary.totals.failed
        ),
        (5, 4, 1)
    );
    assert!(
        summary
            .by_origin
            .iter()
            .any(|row| row.origin == UsageOrigin::Chat && row.totals.requests == 2)
    );
}

fn assistant_call(id: &str) -> ChatMessage {
    ChatMessage::Assistant {
        content: None,
        tool_calls: Some(vec![ToolCall {
            id: id.to_owned(),
            kind: "function".into(),
            function: ToolFunction {
                name: "search".into(),
                arguments: "{}".into(),
            },
        }]),
        reasoning_content: None,
    }
}

fn usage(input: u64) -> TokenUsage {
    TokenUsage {
        input,
        output: 0,
        prompt_details: None,
    }
}

#[test]
fn compaction_keeps_the_assignment_and_whole_latest_round_and_drops_oversized_tail() {
    assert_eq!(healthy_window(None), 200_000);
    assert_eq!(
        (compaction_limit(200_000), compaction_limit(1_000_000)),
        (160_000, 260_000)
    );
    assert_eq!(normalize_window(Some(&json!("4096"))), Some(4096));
    assert_eq!(normalize_window(Some(&json!(0))), None);
    let messages = vec![
        ChatMessage::user("Compare the prices"),
        assistant_call("s1"),
        ChatMessage::Tool {
            content: "price ".repeat(20_000),
            tool_call_id: "s1".into(),
        },
        assistant_call("s2"),
        ChatMessage::Tool {
            content: "latest result".into(),
            tool_call_id: "s2".into(),
        },
    ];
    assert!(plan_compaction(&messages, None, None, None, Some(usage(100))).is_none());
    let plan = plan_compaction(&messages, None, None, None, Some(usage(290_000))).unwrap();
    assert_eq!(plan.request, Some(0));
    let serialized =
        serde_json::to_string(&apply_compaction(&messages, &plan, "Shop notes")).unwrap();
    assert!(serialized.contains("Shop notes"));
    assert_eq!(serialized.matches("Compare the prices").count(), 1);
    assert!(serialized.contains("s2") && serialized.contains("latest result"));
    assert!(!serialized.contains("s1"));
    let oversized = vec![
        ChatMessage::user("Compare the prices"),
        assistant_call("s1"),
        ChatMessage::Tool {
            content: "yes ".repeat(20_000),
            tool_call_id: "s1".into(),
        },
    ];
    let plan = plan_compaction(&oversized, None, None, Some(10_000), None).unwrap();
    let serialized = serde_json::to_string(&apply_compaction(&oversized, &plan, "notes")).unwrap();
    assert!(serialized.contains("Compare the prices"));
    assert!(!serialized.contains("yes yes"));
}

fn attempt(text: &str, finish: &str, tool_activity: bool) -> TruncationAttempt {
    TruncationAttempt {
        text: text.to_owned(),
        used: Vec::new(),
        generated: Vec::new(),
        finish_reason: finish.to_owned(),
        tool_activity,
        output_tokens: None,
    }
}

#[tokio::test]
async fn truncation_continues_prose_and_grows_tool_budgets_with_a_cap() {
    assert_eq!(
        [
            next_truncation_budget(None),
            next_truncation_budget(Some(100)),
            next_truncation_budget(Some(10_000))
        ],
        [8_192, 8_192, 20_000]
    );
    let done = resolve_truncation(
        attempt("done", "stop", false),
        || false,
        |_| async { Err("must not repeat".to_owned()) },
        |_| async { Err("must not continue".to_owned()) },
    )
    .await
    .unwrap();
    assert_eq!((done.text.as_str(), done.truncated), ("done", false));
    let continued = resolve_truncation(
        attempt("a", "length", false),
        || false,
        |_| async { Err("must not repeat".to_owned()) },
        |_| async { Ok(attempt("b", "stop", false)) },
    )
    .await
    .unwrap();
    assert_eq!(
        (continued.text.as_str(), continued.truncated),
        ("ab", false)
    );
    let mut continued_calls = 0;
    let open = resolve_truncation(
        attempt("one ", "length", false),
        || false,
        |_| async { Err("must not repeat".to_owned()) },
        |_| {
            continued_calls += 1;
            async { Ok(attempt("two ", "length", false)) }
        },
    )
    .await
    .unwrap();
    assert_eq!(continued_calls, MAX_TRUNCATION_ATTEMPTS);
    assert!(open.truncated && open.text.ends_with(TRUNCATED_MARKER));
    let budgets = Arc::new(Mutex::new(Vec::new()));
    let cut = {
        let budgets = budgets.clone();
        resolve_truncation(
            attempt("", "length", true),
            || false,
            move |max_output_tokens| {
                let budgets = budgets.clone();
                async move {
                    budgets.lock().unwrap().push(max_output_tokens);
                    let mut next = attempt("", "length", true);
                    next.output_tokens = Some(u64::from(max_output_tokens));
                    Ok(next)
                }
            },
            |_| async { Err("must not continue prose".to_owned()) },
        )
        .await
        .unwrap()
    };
    let recorded = budgets.lock().unwrap().clone();
    assert_eq!(recorded.len(), MAX_TRUNCATION_ATTEMPTS);
    assert_eq!(recorded[0], 8_192);
    assert!(recorded.windows(2).all(|pair| pair[1] > pair[0]));
    assert!(cut.truncated);
    let clean = resolve_truncation(
        attempt("", "length", true),
        || false,
        |_| async { Ok(attempt("complete", "stop", false)) },
        |_| async { Err("must not continue prose".to_owned()) },
    )
    .await
    .unwrap();
    assert_eq!((clean.text.as_str(), clean.truncated), ("complete", false));
}

#[test]
fn request_media_limits_replace_the_oldest_media_and_reject_oversized_files() {
    let media = |name: &str| json!({"type": "file", "data": {"type": "data", "data": "A".repeat(120)}, "mediaType": "image/png", "filename": name});
    let messages =
        vec![json!({"role": "user", "content": [media("/tmp/old.png"), media("/tmp/new.png")]})];
    assert_eq!(media_sizes(&messages), vec![120, 120]);
    let fitted = fit_media(&messages, 130);
    assert!(fitted.changed);
    let serialized = serde_json::to_string(&fitted.messages).unwrap();
    assert!(serialized.contains("older image removed to keep the request small"));
    assert!(serialized.contains("/tmp/new.png"));
    let oversized = fit_media(&messages, 50);
    assert!(
        serde_json::to_string(&oversized.messages)
            .unwrap()
            .contains("image too large to send to this model")
    );
    assert!(refused_for_size(&StreamError::from_status(413, "")));
    assert!(refused_for_size(&StreamError::from_status(
        400,
        r#"{"error":{"message":"request body is too large"}}"#
    )));
    assert!(!refused_for_size(&StreamError::from_status(400, "")));
    assert_eq!(retry_limit(&[100]), Some(99));
    assert_eq!(retry_limit(&[]), None);
}

#[test]
fn model_capabilities_and_media_learning_distinguish_unknown_from_unsupported() {
    let plain = CatalogModel {
        id: "text".into(),
        context: None,
        images: None,
        audio: None,
        video: None,
        documents: None,
        reasoning: None,
        reasoning_levels: None,
        free: None,
    };
    assert_eq!(model_capabilities(Some(&plain)), None);
    assert_eq!(NO_MODEL_CAPABILITIES.vision, Some(false));
    assert_eq!(UNKNOWN_MODEL_CAPABILITIES.vision, None);
    assert_eq!(modality_for_mime("image/png"), Some(MediaModality::Image));
    assert_eq!(
        modality_for_mime("application/pdf"),
        Some(MediaModality::Document)
    );
    assert!(supports_modality_capability(None, MediaModality::Audio));
    assert!(!supports_modality_capability(
        Some(&NO_MODEL_CAPABILITIES),
        MediaModality::Audio
    ));
    let rows = vec![
        json!({"id": "vision-a", "architecture": {"input_modalities": ["text", "image", "audio"]}}),
        json!({"id": "text-b"}),
        json!({
            "id": "zen-image",
            "modalities": {"input": ["text", "image/jpeg"]},
            "supported_parameters": ["reasoning"],
            "reasoning": {"supported_efforts": ["max", "high", "low"]}
        }),
    ];
    let models = catalog_models_from_rows("https://api.example.test/v1", &rows);
    assert_eq!(
        model_capabilities(Some(&models[0])),
        Some(kou::llm::provider_main::ModelCapabilities {
            vision: Some(true),
            audio: Some(true),
            video: Some(false),
            documents: Some(false)
        })
    );
    assert_eq!(model_capabilities(Some(&models[1])), None);
    assert_eq!(models[2].reasoning, Some(true));
    assert_eq!(
        models[2].reasoning_levels.as_ref().unwrap(),
        &["low", "high", "max"]
    );
    let media_message =
        json!({"role": "user", "content": [{"type": "image", "mediaType": "image/png"}]});
    assert_eq!(
        media_modalities_in(&media_message),
        vec![MediaModality::Image]
    );
    let error = StreamError::from_status(
        400,
        r#"{"error":{"message":"image input is not supported by this model"}}"#,
    );
    let present = [MediaModality::Image, MediaModality::Audio];
    assert_eq!(
        unsupported_modalities(&error, &present),
        Some(vec![MediaModality::Image])
    );
    let patch = reject_patch(&error, &present).unwrap();
    assert_eq!((patch.vision, patch.audio), (Some(false), None));
    let confirmed = confirm_patch(None, &present).unwrap();
    assert_eq!(
        (confirmed.vision, confirmed.audio),
        (Some(true), Some(true))
    );
    assert!(confirm_patch(Some(&patch), &present).is_some());
    assert_eq!(
        clean_spoken_text("[Tue Nov 10, 23:30] Hello. <system>[SILENT]</system>", true),
        "Hello."
    );
    let stored = to_transcript_message(&ChatMessage::User {
        content: UserContent::Parts(vec![ContentPart::Text {
            text: "kept".into(),
        }]),
    });
    assert_eq!(stored.role.as_str(), "user");
    assert!(stored.raw.unwrap().contains("kept"));
}
