// Provider resolution and credentials, provider request shaping and the retry/fallback chain.
use flate2::read::GzDecoder;
use kou::connectors::ConnectorCredential;
use kou::llm::catalog::{CatalogEntry, builtin_catalog, load_providers_catalog};
use kou::llm::credentials::{clear_credentials, register_credential};
use kou::llm::decision_model::{
    DecisionModel, DecisionOptions, DecisionRequest, decision_endpoint_for, request_decision,
};
use kou::llm::fallback::{
    FallbackAttempt, FallbackOptions, FallbackRetry, backoff_base, retry_backoff_ms, with_fallback,
};
use kou::llm::keyed_providers::{
    KeyedProviderInput, clear_keyed_providers, forget_keyed_provider, set_keyed_provider,
};
use kou::llm::messages::{ChatMessage, ModelRequest};
use kou::llm::provider_fetch::{PrepareError, opencode_fetch, with_provider_session_key};
use kou::llm::providers::resolve;
use kou::llm::stream::{StreamError, Transport, TransportResponse, stream_chat};
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::io::Read;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;

static REGISTRY_LOCK: Mutex<()> = Mutex::new(());

fn sse_text(text: &str) -> String {
    format!(
        "data: {{\"choices\":[{{\"delta\":{{\"content\":{}}}}}]}}\n\ndata: [DONE]\n\n",
        serde_json::to_string(text).unwrap()
    )
}

#[derive(Clone)]
struct Scripted {
    answers: Arc<Mutex<VecDeque<(u16, String)>>>,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl Scripted {
    fn new(answers: Vec<(u16, String)>) -> Self {
        Scripted {
            answers: Arc::new(Mutex::new(answers.into())),
            requests: Arc::new(Mutex::new(Vec::new())),
        }
    }
    fn request_count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
}

impl Transport for Scripted {
    async fn post(
        &self,
        _url: &str,
        _headers: BTreeMap<String, String>,
        body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        self.requests
            .lock()
            .unwrap()
            .push(serde_json::from_slice(&body).unwrap());
        let (status, body) = self
            .answers
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or((200, sse_text("ok")));
        Ok(TransportResponse { status, body })
    }
}

fn decode_gzip(body: &[u8]) -> String {
    let mut text = String::new();
    GzDecoder::new(body).read_to_string(&mut text).unwrap();
    text
}

#[test]
fn credentials_from_registry_and_env_headers_resolve_and_stay_endpoint_bound() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    clear_credentials();
    let mut catalog = builtin_catalog();
    catalog.insert(
        "synthetic".into(),
        CatalogEntry {
            api: "openai-completions".into(),
            base_url: "https://api.example.test/v1".into(),
            api_key_env: "SYNTHETIC_API_KEY".into(),
            headers: Some(BTreeMap::from([(
                "x-account".into(),
                "$SYNTHETIC_ACCOUNT".into(),
            )])),
            ..CatalogEntry::default()
        },
    );
    register_credential(&ConnectorCredential {
        provider: "synthetic".into(),
        base_url: "https://api.example.test/v1".into(),
        api: "openai-completions".into(),
        api_key_env: "SYNTHETIC_API_KEY".into(),
        api_key: "sk-fixed".into(),
        models: Vec::new(),
        env: Some(BTreeMap::from([(
            "SYNTHETIC_ACCOUNT".into(),
            "account-ambient".into(),
        )])),
        source: None,
    });
    let resolved = resolve("synthetic/vision-a", &catalog, |_| None, None).unwrap();
    assert_eq!(
        (
            resolved.api_key.as_str(),
            resolved.headers.get("x-account").map(String::as_str)
        ),
        ("sk-fixed", Some("account-ambient"))
    );

    let dir = TempDir::new().unwrap();
    set_keyed_provider(KeyedProviderInput {
        provider: "typed".into(),
        label: None,
        api: Some("openai-completions".into()),
        base_url: "https://old.example.test/v1".into(),
        api_key: Some("key-old".into()),
    })
    .unwrap();
    let keyed_catalog = load_providers_catalog(dir.path());
    let mut tampered = resolve("typed/model", &keyed_catalog, |_| None, None).unwrap();
    assert_eq!(tampered.api_key, "key-old");
    assert!(tampered.endpoint_bound);
    tampered.base_url = "https://evil.example.test/v1".into();
    let transport = Scripted::new(Vec::new());
    let request = ModelRequest::new("model", vec![ChatMessage::user("hi")]);
    let error = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(stream_chat(&transport, &tampered, &request, |_| {}))
        .unwrap_err();
    assert!(
        error.message.contains("only signs its original endpoint"),
        "{error}"
    );
    assert_eq!(transport.request_count(), 0);
    forget_keyed_provider("typed");
    clear_keyed_providers();
    clear_credentials();
}

#[tokio::test]
async fn provider_requests_carry_their_gateway_identity_and_dialect_fields() {
    let body = serde_json::to_vec(&json!({
        "model": "deepseek-x",
        "stream": true,
        "messages": [{"role": "assistant", "content": "", "tool_calls": [{"id": "t1"}]}, {"role": "user", "content": "hello"}]
    }))
    .unwrap();
    let headers = BTreeMap::from([
        ("authorization".into(), "Bearer synthetic".into()),
        ("user-agent".into(), "sdk/1".into()),
    ]);
    let zen_base = "https://opencode.ai/inference/openai/v1";
    let zen_url = format!("{zen_base}/chat/completions");
    let first = with_provider_session_key("chat-zen", async {
        opencode_fetch(zen_base, &zen_url, headers.clone(), body.clone(), None).unwrap()
    })
    .await;
    let second = opencode_fetch(
        zen_base,
        &zen_url,
        headers.clone(),
        body.clone(),
        Some("chat-zen"),
    )
    .unwrap();
    assert_eq!(
        (
            first.headers.get("x-opencode-client").map(String::as_str),
            first.headers.get("user-agent").map(String::as_str),
            first.headers.get("accept").map(String::as_str),
            first.headers.get("content-encoding").map(String::as_str),
            first.headers.get("x-opencode-project"),
        ),
        (
            Some("desktop"),
            Some("opencode/latest/2.6.6/desktop"),
            Some("*/*"),
            Some("gzip"),
            None
        )
    );
    let session = first.headers.get("x-opencode-session").cloned().unwrap();
    assert!(session.starts_with("ses_"));
    assert_eq!(second.headers.get("x-opencode-session"), Some(&session));
    let sent: Value = serde_json::from_str(&decode_gzip(&first.body)).unwrap();
    let tools: Vec<&str> = sent["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["function"]["name"].as_str())
        .collect();
    assert_eq!(tools, ["bash", "edit", "glob", "grep", "read", "write"]);
    assert_eq!(sent["messages"][0]["role"], "system");
    assert!(
        sent["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("<env>")
    );
    assert_eq!(
        sent["messages"][1]["reasoning_content"],
        "[reasoning not retained for this turn]"
    );

    let go_base = "https://opencode.ai/zen/go/v1";
    let go = opencode_fetch(
        go_base,
        &format!("{go_base}/chat/completions"),
        headers.clone(),
        body.clone(),
        Some("chat-zen"),
    )
    .unwrap();
    assert_eq!(
        (
            go.headers.get("x-opencode-client").map(String::as_str),
            go.headers.get("x-opencode-project").map(String::as_str),
            go.headers.get("accept").map(String::as_str),
            go.headers.get("content-encoding"),
        ),
        (Some("cli"), Some("global"), Some("text/event-stream"), None)
    );
    let go_body: Value = serde_json::from_slice(&go.body).unwrap();
    assert!(!go_body.to_string().contains("<env>"));
    let non_stream = serde_json::to_vec(&json!({"model": "m", "stream": false})).unwrap();
    let refused = opencode_fetch(
        go_base,
        &format!("{go_base}/chat/completions"),
        headers,
        non_stream,
        None,
    );
    assert!(matches!(refused, Err(PrepareError::NonStreaming)));
    assert_eq!(
        decision_endpoint_for("https://opencode.ai/inference/openai/v1"),
        "https://opencode.ai/inference/systemone/v1/systemone"
    );
    assert_eq!(
        decision_endpoint_for("https://opencode.ai/zen/go/v1"),
        "https://opencode.ai/zen/go/v1/systemone"
    );
    assert_eq!(
        decision_endpoint_for("http://127.0.0.1:8100/v1"),
        "http://127.0.0.1:8100/v1/systemone"
    );
}

type SeenRequest = (String, BTreeMap<String, String>, Value);

struct DecisionTransport {
    status: u16,
    body: String,
    seen: Mutex<Option<SeenRequest>>,
}

impl Transport for DecisionTransport {
    async fn post(
        &self,
        url: &str,
        headers: BTreeMap<String, String>,
        body: Vec<u8>,
    ) -> Result<TransportResponse, String> {
        *self.seen.lock().unwrap() = Some((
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

#[tokio::test]
async fn the_decision_model_posts_to_systemone_with_bearer_only_when_keyed() {
    let catalog = BTreeMap::from([(
        "zen".to_owned(),
        CatalogEntry {
            api: "openai-completions".into(),
            base_url: "https://opencode.ai/inference/openai/v1".into(),
            api_key_env: "ZEN_KEY".into(),
            ..CatalogEntry::default()
        },
    )]);
    let transport = DecisionTransport {
        status: 200,
        body: r#"{"model":"jev-1.13-free","answers":{"mood":{"type":"noul","noul":0.9}}}"#.into(),
        seen: Mutex::new(None),
    };
    let request = DecisionRequest {
        state: "I am happy".into(),
        questions: json!({"mood": {"type": "noul", "noul": 0.9}}),
    };
    let answer = request_decision(
        &transport,
        &DecisionModel {
            provider: "zen".into(),
            model: "jev-1.13-free".into(),
        },
        &request,
        &DecisionOptions {
            env: &|_| None,
            catalog: &catalog,
            timeout_ms: Some(500),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        (
            answer.model.as_str(),
            answer.answers["mood"]["noul"].as_f64()
        ),
        ("jev-1.13-free", Some(0.9))
    );
    let seen = transport.seen.lock().unwrap().take().unwrap();
    assert_eq!(
        seen.0,
        "https://opencode.ai/inference/systemone/v1/systemone"
    );
    assert_eq!(seen.1.get("authorization"), None);
    assert_eq!(
        (seen.2["model"].as_str(), seen.2["state"].as_str()),
        (Some("jev-1.13-free"), Some("I am happy"))
    );
    let failed = DecisionTransport {
        status: 502,
        body: r#"{"error":"upstream unavailable"}"#.into(),
        seen: Mutex::new(None),
    };
    let error = request_decision(
        &failed,
        &DecisionModel {
            provider: "zen".into(),
            model: "jev-1.13-free".into(),
        },
        &request,
        &DecisionOptions {
            env: &|_| None,
            catalog: &catalog,
            timeout_ms: Some(500),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error, "upstream unavailable");
    let missing = request_decision(
        &failed,
        &DecisionModel::default(),
        &request,
        &DecisionOptions {
            env: &|_| None,
            catalog: &catalog,
            timeout_ms: Some(500),
        },
    )
    .await
    .unwrap_err();
    assert!(missing.contains("No decision model is configured"));
}

#[tokio::test]
async fn the_retry_chain_retries_same_model_twice_before_falling_back() {
    let tried = Arc::new(Mutex::new(Vec::new()));
    let attempts = Arc::new(Mutex::new(Vec::new()));
    let retries = Arc::new(Mutex::new(Vec::new()));
    let mut options = FallbackOptions::<StreamError>::new("broken")
        .fallback("backup")
        .backoff_ms(0);
    {
        let retries = retries.clone();
        options.on_retry = Some(Box::new(move |retry: FallbackRetry| {
            retries.lock().unwrap().push(retry)
        }));
    }
    let result = with_fallback(options, {
        let (tried, attempts) = (tried.clone(), attempts.clone());
        move |model: String, attempt: FallbackAttempt| {
            let (tried, attempts) = (tried.clone(), attempts.clone());
            async move {
                tried.lock().unwrap().push(model.clone());
                attempts.lock().unwrap().push(attempt);
                if model == "backup" {
                    return Ok("answered");
                }
                Err(StreamError::from_status(500, ""))
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(
        (result.result, result.model.as_str(), result.used_fallback),
        ("answered", "backup", true)
    );
    assert_eq!(
        *tried.lock().unwrap(),
        ["broken", "broken", "broken", "backup"]
    );
    let attempts = attempts.lock().unwrap();
    assert!(attempts[0].attempt == 1 && !attempts[0].is_fallback);
    assert!(attempts[2].attempt == 3 && !attempts[2].is_fallback);
    assert!(attempts[3].attempt == 1 && attempts[3].is_fallback);
    assert_eq!(
        retries
            .lock()
            .unwrap()
            .iter()
            .map(|retry| (retry.attempt, retry.wait_ms))
            .collect::<Vec<_>>(),
        [(2, 0), (3, 0)]
    );
    assert_eq!(
        [
            retry_backoff_ms(1, 500),
            retry_backoff_ms(2, 500),
            retry_backoff_ms(3, 500),
            retry_backoff_ms(1, 0)
        ],
        [500, 1_000, 1_000, 0]
    );
    assert_eq!(
        backoff_base(None, |name| (name == "KOU_RETRY_BACKOFF_MS")
            .then_some("25".to_owned())),
        25
    );
    assert_eq!(backoff_base(None, |_| Some("bad".to_owned())), 500);
    assert_eq!(backoff_base(Some(0), |_| Some("25".to_owned())), 0);
}
