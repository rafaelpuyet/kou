// HTTP embedder and reranker clients, the cooldown fallback and the provider selectors.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kou::config::{EmbeddingProvider, Embeddings, Reranker as RerankerConfig, RerankerProvider};
use kou::memory::RerankerKind;
use kou::memory::{
    Embedder, EmbedderKind, HttpEmbedder, HttpJsonTransport, HttpReranker, HttpResponse,
    RerankResult, Reranker, ResilientEmbedder, embedder_from_config, reranker_from_config,
};
use serde_json::{Value, json};
use tempfile::tempdir;

type RecordedCalls = Arc<Mutex<Vec<(String, Option<String>, Value, Duration)>>>;

#[derive(Clone)]
struct FakeTransport {
    calls: RecordedCalls,
    responses: Arc<Mutex<Vec<Result<HttpResponse, String>>>>,
}

impl FakeTransport {
    fn new(responses: Vec<Result<HttpResponse, String>>) -> Self {
        FakeTransport {
            calls: Arc::new(Mutex::new(Vec::new())),
            responses: Arc::new(Mutex::new(responses)),
        }
    }

    fn calls(&self) -> Vec<(String, Option<String>, Value, Duration)> {
        self.calls.lock().unwrap().clone()
    }
}

impl HttpJsonTransport for FakeTransport {
    fn post_json(
        &self,
        url: &str,
        bearer: Option<&str>,
        body: &Value,
        timeout: Duration,
    ) -> Result<HttpResponse, String> {
        self.calls.lock().unwrap().push((
            url.to_owned(),
            bearer.map(str::to_owned),
            body.clone(),
            timeout,
        ));
        let mut responses = self.responses.lock().unwrap();
        if responses.is_empty() {
            return Err("no fake response".to_owned());
        }
        responses.remove(0)
    }
}

fn ok(status: u16, body: Value) -> Result<HttpResponse, String> {
    Ok(HttpResponse {
        status,
        body: body.to_string(),
    })
}

#[test]
fn http_embedder_and_reranker_parse_responses_retry_and_fall_back() {
    let embed_transport = FakeTransport::new(vec![
        ok(200, json!({"data": [{"embedding": [1.0, 0.0]}]})),
        Ok(HttpResponse {
            status: 500,
            body: "busy".to_owned(),
        }),
        ok(200, json!({"data": [{"embedding": [0.0, 1.0]}]})),
        Ok(HttpResponse {
            status: 400,
            body: "bad input".to_owned(),
        }),
    ]);
    let embedder = HttpEmbedder::with_transport(
        "https://example.com/v1///",
        "embed-model",
        "secret",
        Arc::new(embed_transport.clone()),
    )
    .with_batch_size(1)
    .with_retry_base(Duration::ZERO);
    assert_eq!(
        (embedder.name(), embedder.identity(), embedder.dim()),
        (
            "http:embed-model",
            "http:embed-model@https://example.com/v1",
            0
        )
    );
    let vectors = embedder.embed(&["a".to_owned(), "b".to_owned()]).unwrap();
    assert_eq!(vectors, vec![vec![1.0, 0.0], vec![0.0, 1.0]]);
    assert_eq!(embedder.dim(), 2);
    let calls = embed_transport.calls();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0].0, "https://example.com/v1/embeddings");
    assert_eq!(calls[0].1.as_deref(), Some("secret"));
    assert_eq!(calls[0].2["model"], json!("embed-model"));
    assert_eq!(calls[0].2["input"], json!(["a"]));
    let error = embedder.embed(&["c".to_owned()]).unwrap_err().to_string();
    assert!(error.contains("embed HTTP 400: bad input"));
    assert_eq!(embed_transport.calls().len(), 4);

    let resilient = ResilientEmbedder::new(HttpEmbedder::with_transport(
        "https://example.com/v1",
        "broken",
        "",
        Arc::new(FakeTransport::new(vec![Ok(HttpResponse {
            status: 400,
            body: "no".to_owned(),
        })])),
    ));
    assert!(resilient.embed(&["x".to_owned()]).unwrap().is_empty());
    assert!(resilient.cooling_down() && resilient.dim() == 0);
    assert!(resilient.embed(&["x".to_owned()]).unwrap().is_empty());

    let rerank_transport = FakeTransport::new(vec![
        ok(
            200,
            json!({"results": [
                {"index": 1, "relevance_score": 0.9},
                {"index": 0, "score": 0.1}
            ]}),
        ),
        Ok(HttpResponse {
            status: 503,
            body: "down".to_owned(),
        }),
    ]);
    let reranker = HttpReranker::with_transport(
        "https://example.com/",
        "rerank-model",
        "key",
        Arc::new(rerank_transport.clone()),
    );
    let results = reranker
        .rerank("q", &["a".to_owned(), "b".to_owned()], Some(1))
        .unwrap();
    assert_eq!(
        results,
        vec![
            RerankResult {
                index: 1,
                score: 0.9
            },
            RerankResult {
                index: 0,
                score: 0.1
            }
        ]
    );
    let calls = rerank_transport.calls();
    assert_eq!(calls[0].0, "https://example.com/rerank");
    assert_eq!(calls[0].2["top_n"], json!(1));
    assert_eq!(calls[0].2["query"], json!("q"));
    assert_eq!(calls[0].2["documents"], json!(["a", "b"]));
    let error = reranker
        .rerank("q", &["a".to_owned()], None)
        .unwrap_err()
        .to_string();
    assert!(error.contains("rerank HTTP 503: down"));
}

#[test]
fn provider_selectors_choose_local_http_hashing_and_off() {
    let dir = tempdir().unwrap();
    let http = Embeddings {
        base_url: "https://example.com".to_owned(),
        model: "custom".to_owned(),
        api_key: "key".to_owned(),
        provider: EmbeddingProvider::Http,
    };
    let choice = embedder_from_config(&http, dir.path()).unwrap().unwrap();
    assert_eq!(choice.kind(), EmbedderKind::Http);
    assert_eq!(choice.identity(), "http:custom@https://example.com");

    let missing_url = Embeddings {
        base_url: String::new(),
        ..http.clone()
    };
    assert!(
        embedder_from_config(&missing_url, dir.path())
            .unwrap_err()
            .to_string()
            .contains("embeddings.baseUrl is empty")
    );
    let missing_model = Embeddings {
        model: String::new(),
        ..http.clone()
    };
    assert!(
        embedder_from_config(&missing_model, dir.path())
            .unwrap_err()
            .to_string()
            .contains("embeddings.model is empty")
    );
    let auto = Embeddings {
        provider: EmbeddingProvider::Auto,
        ..http.clone()
    };
    assert_eq!(
        embedder_from_config(&auto, dir.path())
            .unwrap()
            .unwrap()
            .kind(),
        EmbedderKind::Http
    );
    let auto_no_model = Embeddings {
        model: String::new(),
        ..auto.clone()
    };
    assert!(
        embedder_from_config(&auto_no_model, dir.path())
            .unwrap()
            .is_none()
    );
    let local = Embeddings {
        provider: EmbeddingProvider::Local,
        base_url: String::new(),
        model: String::new(),
        api_key: String::new(),
    };
    let local_kind = embedder_from_config(&local, dir.path())
        .unwrap()
        .unwrap()
        .kind();
    #[cfg(not(feature = "onnx"))]
    assert_eq!(local_kind, EmbedderKind::Hashing);
    #[cfg(feature = "onnx")]
    assert_eq!(local_kind, EmbedderKind::Onnx);

    let off = RerankerConfig {
        base_url: String::new(),
        model: String::new(),
        api_key: String::new(),
        provider: RerankerProvider::Off,
    };
    assert!(reranker_from_config(&off, dir.path()).unwrap().is_none());
    let local = RerankerConfig {
        provider: RerankerProvider::Local,
        ..off.clone()
    };
    let selected = reranker_from_config(&local, dir.path()).unwrap().unwrap();
    assert_eq!(selected.kind(), RerankerKind::Local);
    assert!(selected.into_reranker().name().starts_with("local-rerank:"));
    let http_reranker = RerankerConfig {
        base_url: "https://example.com".to_owned(),
        model: "rerank-model".to_owned(),
        api_key: "key".to_owned(),
        provider: RerankerProvider::Http,
    };
    let selected = reranker_from_config(&http_reranker, dir.path())
        .unwrap()
        .unwrap();
    assert_eq!(selected.kind(), RerankerKind::Http);
    assert_eq!(selected.into_reranker().name(), "http-rerank:rerank-model");
    let missing = RerankerConfig {
        base_url: String::new(),
        ..http_reranker.clone()
    };
    assert!(
        reranker_from_config(&missing, dir.path())
            .unwrap_err()
            .to_string()
            .contains("reranker.baseUrl is empty")
    );
    let missing = RerankerConfig {
        model: String::new(),
        ..http_reranker.clone()
    };
    assert!(
        reranker_from_config(&missing, dir.path())
            .unwrap_err()
            .to_string()
            .contains("reranker.model is empty")
    );
    let auto = RerankerConfig {
        provider: RerankerProvider::Auto,
        ..http_reranker.clone()
    };
    assert_eq!(
        reranker_from_config(&auto, dir.path())
            .unwrap()
            .unwrap()
            .kind(),
        RerankerKind::Http
    );
    let auto_no_model = RerankerConfig {
        model: String::new(),
        ..auto.clone()
    };
    assert!(
        reranker_from_config(&auto_no_model, dir.path())
            .unwrap()
            .is_none()
    );
    let auto_local = RerankerConfig {
        base_url: String::new(),
        ..auto
    };
    assert_eq!(
        reranker_from_config(&auto_local, dir.path())
            .unwrap()
            .unwrap()
            .kind(),
        RerankerKind::Local
    );
}
