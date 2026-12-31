// Memory search follows the live embedder and reranker settings end to end.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use kou::app::settings::{EmbedderChoice, RerankerChoice, SearchChoice};
use kou::app::{effective_embeddings, effective_reranker};
use kou::config::Config;
use kou::memory::MemoryConfigSource;
use kou::tools::Tool;
use kou::tools::memory::MemoryTool;
use serde_json::{Value, json};
use tempfile::tempdir;

#[derive(Clone, Default)]
struct Seen {
    embeddings: Arc<AtomicUsize>,
    reranks: Arc<Mutex<Vec<Vec<String>>>>,
}

async fn embeddings(State(seen): State<Seen>, Json(body): Json<Value>) -> Json<Value> {
    seen.embeddings.fetch_add(1, Ordering::SeqCst);
    let data: Vec<Value> = body["input"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|value| {
            let text = value.as_str().unwrap_or("");
            let embedding = if text.contains("luz") || text.contains("farol") {
                json!([1.0, 0.0])
            } else {
                json!([0.0, 1.0])
            };
            json!({ "embedding": embedding })
        })
        .collect();
    Json(json!({ "data": data }))
}

async fn rerank(State(seen): State<Seen>, Json(body): Json<Value>) -> Json<Value> {
    let documents = body["documents"].as_array().cloned().unwrap_or_default();
    seen.reranks.lock().unwrap().push(
        documents
            .iter()
            .map(|value| value.as_str().unwrap_or("").to_owned())
            .collect(),
    );
    let results: Vec<Value> = (0..documents.len())
        .rev()
        .map(|index| json!({ "index": index, "relevance_score": 1.0 - 0.1 * index as f64 }))
        .collect();
    Json(json!({ "results": results }))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn memory_search_uses_the_configured_http_models() {
    let seen = Seen::default();
    let app = Router::new()
        .route("/embeddings", post(embeddings))
        .route("/rerank", post(rerank))
        .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let dir = tempdir().unwrap();
    let memory = dir.path().join("memory");
    std::fs::create_dir_all(memory.join("notes")).unwrap();
    std::fs::write(memory.join("notes/uno.md"), "# Uno\n\nuna luz").unwrap();
    std::fs::write(memory.join("notes/dos.md"), "# Dos\n\notra luz").unwrap();

    let base_url = format!("http://{addr}");
    let choice = SearchChoice {
        embedder: Some(EmbedderChoice {
            provider: Some("http".to_owned()),
            base_url: Some(base_url.clone()),
            model: Some("embed-model".to_owned()),
            api_key: None,
        }),
        reranker: Some(RerankerChoice {
            provider: Some("http".to_owned()),
            base_url: Some(base_url),
            model: Some("rerank-model".to_owned()),
            api_key: None,
        }),
    };
    let config = Config::default();
    let source: MemoryConfigSource = Arc::new(move || {
        (
            effective_embeddings(&config, &choice),
            effective_reranker(&config, &choice),
        )
    });
    let tool = MemoryTool::with_models(dir.path(), memory, source);
    let output = tool
        .run(json!({
            "action": "search",
            "semantic": ["farol"],
            "keyword": ["zzzz-no-match"],
            "topK": 2,
        }))
        .await
        .unwrap();
    let value: Value = serde_json::from_str(&output.content).unwrap();
    let results = value["results"].as_array().unwrap();
    assert_eq!(results.len(), 2);
    let paths: Vec<&str> = results
        .iter()
        .map(|entry| entry["path"].as_str().unwrap())
        .collect();
    assert!(paths.contains(&"notes/uno.md") && paths.contains(&"notes/dos.md"));
    assert!(seen.embeddings.load(Ordering::SeqCst) >= 1);
    assert_eq!(seen.reranks.lock().unwrap().len(), 1);
}
