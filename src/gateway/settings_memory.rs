//! Memory model snapshot shared by settings reads and validation.
use serde_json::{Map, Value, json};

use crate::config::Config;

pub(super) fn memory_snapshot(config: &Config, raw: &Map<String, Value>) -> (Value, Value) {
    let on = |value: &str| !value.trim().is_empty();
    let entry = |kind: &str, provider: &str, base_url: &str, model: &str| -> Value {
        let stored = raw.get(kind).and_then(Value::as_object);
        let provider = stored
            .and_then(|entry| entry.get("provider"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(provider)
            .to_owned();
        let base_url = stored
            .and_then(|entry| entry.get("baseUrl"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or(base_url)
            .to_owned();
        let model = stored
            .and_then(|entry| entry.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or(model)
            .to_owned();
        let key = stored
            .and_then(|entry| entry.get("apiKey"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        json!({
            "provider": provider,
            "baseUrl": base_url,
            "model": model,
            "hasKey": on(key),
        })
    };
    let seed_embedder = match config.embeddings.provider {
        crate::config::EmbeddingProvider::Http => "http",
        crate::config::EmbeddingProvider::Local | crate::config::EmbeddingProvider::Auto => "local",
    };
    let seed_reranker = match config.reranker.provider {
        crate::config::RerankerProvider::Http => "http",
        crate::config::RerankerProvider::Off => "off",
        crate::config::RerankerProvider::Local | crate::config::RerankerProvider::Auto => "local",
    };
    let mut embedder = entry(
        "embedder",
        seed_embedder,
        config.embeddings.base_url.trim(),
        config.embeddings.model.trim(),
    );
    let mut reranker = entry(
        "reranker",
        seed_reranker,
        config.reranker.base_url.trim(),
        config.reranker.model.trim(),
    );
    if on(&config.embeddings.api_key) {
        embedder["hasKey"] = Value::Bool(true);
    }
    if on(&config.reranker.api_key) {
        reranker["hasKey"] = Value::Bool(true);
    }
    (embedder, reranker)
}
