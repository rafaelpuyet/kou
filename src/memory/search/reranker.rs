// Reranker: optional `/rerank` client or the in-process ONNX reranker; when absent or
// failing, retrieval keeps its fused order.
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::config::{Reranker as RerankerConfig, RerankerProvider};
use crate::memory::MemoryError;

use super::http::{HttpJsonTransport, ReqwestTransport};

pub const DEFAULT_RERANKER_MODEL: &str = "onnx-community/Qwen3-Reranker-0.6B-ONNX";
pub const DEFAULT_RERANKER_SIZE_MB: u32 = 1174;
pub const DEFAULT_RERANKER_DTYPE: &str = "q8";
pub const MAX_RERANK_TOKENS: usize = 512;
const RERANK_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq)]
pub struct RerankResult {
    pub index: usize,
    pub score: f32,
}

pub trait Reranker: Send + Sync {
    fn name(&self) -> &str;
    fn rerank(
        &self,
        query: &str,
        documents: &[String],
        top_n: Option<usize>,
    ) -> Result<Vec<RerankResult>, MemoryError>;
}

impl<T: Reranker + ?Sized> Reranker for Box<T> {
    fn name(&self) -> &str {
        (**self).name()
    }

    fn rerank(
        &self,
        query: &str,
        documents: &[String],
        top_n: Option<usize>,
    ) -> Result<Vec<RerankResult>, MemoryError> {
        (**self).rerank(query, documents, top_n)
    }
}

/// HTTP `/rerank` client.
pub struct HttpReranker {
    name: String,
    base_url: String,
    model: String,
    api_key: String,
    transport: Arc<dyn HttpJsonTransport>,
}

impl HttpReranker {
    pub fn new(base_url: &str, model: &str, api_key: &str) -> Self {
        Self::with_transport(base_url, model, api_key, Arc::new(ReqwestTransport))
    }

    pub fn with_transport(
        base_url: &str,
        model: &str,
        api_key: &str,
        transport: Arc<dyn HttpJsonTransport>,
    ) -> Self {
        HttpReranker {
            name: format!("http-rerank:{model}"),
            base_url: base_url.trim_end_matches('/').to_owned(),
            model: model.to_owned(),
            api_key: api_key.to_owned(),
            transport,
        }
    }
}

impl Reranker for HttpReranker {
    fn name(&self) -> &str {
        &self.name
    }

    fn rerank(
        &self,
        query: &str,
        documents: &[String],
        top_n: Option<usize>,
    ) -> Result<Vec<RerankResult>, MemoryError> {
        let url = format!("{}/rerank", self.base_url);
        let body = json!({
            "model": self.model,
            "query": query,
            "documents": documents,
            "top_n": top_n.unwrap_or(documents.len()),
        });
        let bearer = (!self.api_key.is_empty()).then_some(self.api_key.as_str());
        let response = self
            .transport
            .post_json(&url, bearer, &body, RERANK_TIMEOUT)
            .map_err(MemoryError::Other)?;
        if !(200..300).contains(&response.status) {
            return Err(MemoryError::Other(format!(
                "rerank HTTP {}: {}",
                response.status, response.body
            )));
        }
        let json: Value = serde_json::from_str(&response.body)
            .map_err(|error| MemoryError::Other(format!("invalid rerank response: {error}")))?;
        let results = json
            .get("results")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut out = Vec::with_capacity(results.len());
        for result in results {
            let Some(index) = result.get("index").and_then(Value::as_u64) else {
                continue;
            };
            let score = result
                .get("relevance_score")
                .and_then(Value::as_f64)
                .or_else(|| result.get("score").and_then(Value::as_f64))
                .unwrap_or(0.0);
            out.push(RerankResult {
                index: index as usize,
                score: score as f32,
            });
        }
        Ok(out)
    }
}

use super::reranker_local::LocalReranker;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RerankerKind {
    Local,
    Http,
}

pub enum RerankerChoice {
    Local(LocalReranker),
    Http(HttpReranker),
}

impl std::fmt::Debug for RerankerChoice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("RerankerChoice").field(&self.kind()).finish()
    }
}

impl RerankerChoice {
    pub fn kind(&self) -> RerankerKind {
        match self {
            RerankerChoice::Local(_) => RerankerKind::Local,
            RerankerChoice::Http(_) => RerankerKind::Http,
        }
    }

    pub fn into_reranker(self) -> Box<dyn Reranker> {
        match self {
            RerankerChoice::Local(inner) => Box::new(inner),
            RerankerChoice::Http(inner) => Box::new(inner),
        }
    }
}

/// Builds a reranker from config, or null when the HTTP endpoint is incomplete or off.
pub fn reranker_from_config(
    config: &RerankerConfig,
    data_dir: &Path,
) -> Result<Option<RerankerChoice>, MemoryError> {
    let base_url = config.base_url.trim();
    let model = config.model.trim();
    let local = || {
        let model = (!model.is_empty()).then_some(model);
        RerankerChoice::Local(LocalReranker::new(data_dir, model))
    };
    match config.provider {
        RerankerProvider::Off => Ok(None),
        RerankerProvider::Local => Ok(Some(local())),
        RerankerProvider::Http => {
            if base_url.is_empty() {
                return Err(MemoryError::invalid(
                    "reranker.provider is \"http\" but reranker.baseUrl is empty",
                ));
            }
            if model.is_empty() {
                return Err(MemoryError::invalid(
                    "reranker.provider is \"http\" but reranker.model is empty",
                ));
            }
            Ok(Some(RerankerChoice::Http(HttpReranker::new(
                base_url,
                model,
                &config.api_key,
            ))))
        }
        RerankerProvider::Auto => {
            if base_url.is_empty() {
                Ok(Some(local()))
            } else if model.is_empty() {
                Ok(None)
            } else {
                Ok(Some(RerankerChoice::Http(HttpReranker::new(
                    base_url,
                    model,
                    &config.api_key,
                ))))
            }
        }
    }
}

pub fn build_reranker(
    config: &RerankerConfig,
    data_dir: &Path,
) -> Result<Option<Box<dyn Reranker>>, MemoryError> {
    Ok(reranker_from_config(config, data_dir)?.map(RerankerChoice::into_reranker))
}

/// A failure keeps the fused order and is not retried for five minutes.
pub struct ResilientReranker<E: Reranker> {
    inner: E,
    retry_at: Mutex<Option<Instant>>,
}

impl<E: Reranker> ResilientReranker<E> {
    pub fn new(inner: E) -> Self {
        ResilientReranker {
            inner,
            retry_at: Mutex::new(None),
        }
    }

    fn cooling_down_at(&self, now: Instant) -> bool {
        let mut guard = self
            .retry_at
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        match *guard {
            Some(retry_at) if now < retry_at => true,
            Some(_) => {
                *guard = None;
                false
            }
            None => false,
        }
    }

    pub fn cooling_down(&self) -> bool {
        self.cooling_down_at(Instant::now())
    }
}

impl<E: Reranker> Reranker for ResilientReranker<E> {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn rerank(
        &self,
        query: &str,
        documents: &[String],
        top_n: Option<usize>,
    ) -> Result<Vec<RerankResult>, MemoryError> {
        if self.cooling_down() {
            return Ok(Vec::new());
        }
        match self.inner.rerank(query, documents, top_n) {
            Ok(results) => Ok(results),
            Err(_) => {
                let mut guard = self
                    .retry_at
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                *guard = Some(Instant::now() + Duration::from_secs(5 * 60));
                Ok(Vec::new())
            }
        }
    }
}

/// null = no reranker.
pub fn resilient_reranker(reranker: Option<Box<dyn Reranker>>) -> Option<Box<dyn Reranker>> {
    reranker.map(|inner| Box::new(ResilientReranker::new(inner)) as Box<dyn Reranker>)
}
