// Embedder abstraction for the semantic lane. Local ONNX and HTTP providers plug in through
// this trait; the hash embedder keeps search usable without an external model.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::memory::MemoryError;

use super::http::{HttpJsonTransport, ReqwestTransport};

pub const DEFAULT_EMBEDDING_MODEL: &str = "onnx-community/Qwen3-Embedding-0.6B-ONNX";
pub const DEFAULT_EMBEDDING_SIZE_MB: u32 = 596;
pub const DEFAULT_EMBEDDING_DTYPE: &str = "q8";
const EMBED_TIMEOUT: Duration = Duration::from_millis(55_000);
const MAX_BACKOFF: Duration = Duration::from_millis(20_000);

pub trait Embedder: Send + Sync {
    fn name(&self) -> &str;
    /// Also pins the endpoint or model, so two providers never share vectors.
    fn identity(&self) -> &str;
    /// 0 until the first embed call.
    fn dim(&self) -> usize;
    fn cooling_down(&self) -> bool {
        false
    }
    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, MemoryError>;
}

/// Deterministic bag-of-words hashing into a fixed number of buckets.
pub struct HashingEmbedder {
    dim: usize,
    identity: String,
}

impl HashingEmbedder {
    pub fn new(dim: usize) -> Self {
        let dim = dim.max(1);
        let identity = format!("hash:bow:{dim}");
        HashingEmbedder { dim, identity }
    }
}

impl Embedder for HashingEmbedder {
    fn name(&self) -> &str {
        &self.identity
    }

    fn identity(&self) -> &str {
        &self.identity
    }

    fn dim(&self) -> usize {
        self.dim
    }

    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, MemoryError> {
        let mut vectors = Vec::with_capacity(texts.len());
        for text in texts {
            let mut vector = vec![0.0f32; self.dim];
            for word in text.to_lowercase().split(|c: char| !c.is_alphanumeric()) {
                if word.is_empty() {
                    continue;
                }
                let mut hash: u32 = 0;
                for c in word.chars() {
                    hash = hash.wrapping_mul(31).wrapping_add(c as u32);
                }
                vector[(hash as usize) % self.dim] += 1.0;
            }
            vectors.push(vector);
        }
        Ok(vectors)
    }
}

/// The semantic lane is an enhancement, never a single point of failure: a failed embedder
/// returns no vectors and is not retried for five minutes.
pub struct ResilientEmbedder<E: Embedder> {
    inner: E,
    retry_at: Mutex<Option<Instant>>,
}

impl<E: Embedder> ResilientEmbedder<E> {
    pub fn new(inner: E) -> Self {
        ResilientEmbedder {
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
}

impl<E: Embedder> Embedder for ResilientEmbedder<E> {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn identity(&self) -> &str {
        self.inner.identity()
    }

    fn dim(&self) -> usize {
        if self.cooling_down() {
            0
        } else {
            self.inner.dim()
        }
    }

    fn cooling_down(&self) -> bool {
        self.cooling_down_at(Instant::now())
    }

    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, MemoryError> {
        if self.cooling_down() {
            return Ok(Vec::new());
        }
        match self.inner.embed(texts) {
            Ok(vectors) => Ok(vectors),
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

impl<T: Embedder + ?Sized> Embedder for Box<T> {
    fn name(&self) -> &str {
        (**self).name()
    }

    fn identity(&self) -> &str {
        (**self).identity()
    }

    fn dim(&self) -> usize {
        (**self).dim()
    }

    fn cooling_down(&self) -> bool {
        (**self).cooling_down()
    }

    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, MemoryError> {
        (**self).embed(texts)
    }
}

/// OpenAI-compatible `/embeddings` client with bounded batching and retries.
pub struct HttpEmbedder {
    name: String,
    identity: String,
    base_url: String,
    model: String,
    api_key: String,
    batch_size: usize,
    dim: AtomicUsize,
    transport: Arc<dyn HttpJsonTransport>,
    retry_base: Duration,
}

impl HttpEmbedder {
    pub fn new(base_url: &str, model: &str, api_key: &str) -> Self {
        Self::with_transport(base_url, model, api_key, Arc::new(ReqwestTransport))
    }

    pub fn with_transport(
        base_url: &str,
        model: &str,
        api_key: &str,
        transport: Arc<dyn HttpJsonTransport>,
    ) -> Self {
        let base_url = base_url.trim_end_matches('/').to_owned();
        HttpEmbedder {
            name: format!("http:{model}"),
            identity: format!("http:{model}@{base_url}"),
            base_url,
            model: model.to_owned(),
            api_key: api_key.to_owned(),
            batch_size: 64,
            dim: AtomicUsize::new(0),
            transport,
            retry_base: Duration::from_secs(1),
        }
    }

    pub fn with_batch_size(mut self, batch_size: usize) -> Self {
        self.batch_size = batch_size.max(1);
        self
    }

    pub fn with_retry_base(mut self, retry_base: Duration) -> Self {
        self.retry_base = retry_base;
        self
    }

    fn backoff(&self, attempt: u32) -> Duration {
        self.retry_base
            .saturating_mul(1u32.checked_shl(attempt).unwrap_or(u32::MAX))
            .min(MAX_BACKOFF)
    }

    fn embed_batch(&self, batch: &[String]) -> Result<Vec<Vec<f32>>, MemoryError> {
        let url = format!("{}/embeddings", self.base_url);
        let bearer = (!self.api_key.is_empty()).then_some(self.api_key.as_str());
        let body = json!({ "model": self.model, "input": batch });
        let mut last_err = "embed: no attempts".to_owned();
        for attempt in 0..6u32 {
            let response = self.transport.post_json(&url, bearer, &body, EMBED_TIMEOUT);
            let response = match response {
                Ok(response) => response,
                Err(error) => {
                    last_err = error;
                    let delay = self.backoff(attempt);
                    if !delay.is_zero() {
                        std::thread::sleep(delay);
                    }
                    continue;
                }
            };
            if (200..300).contains(&response.status) {
                return self.parse_response(&response.body);
            }
            last_err = format!("embed HTTP {}: {}", response.status, response.body);
            if response.status != 429 && response.status < 500 {
                return Err(MemoryError::Other(last_err));
            }
            let delay = self.backoff(attempt);
            if !delay.is_zero() {
                std::thread::sleep(delay);
            }
        }
        Err(MemoryError::Other(last_err))
    }

    fn parse_response(&self, body: &str) -> Result<Vec<Vec<f32>>, MemoryError> {
        let json: Value = serde_json::from_str(body)
            .map_err(|error| MemoryError::Other(format!("invalid embed response: {error}")))?;
        let data = json
            .get("data")
            .and_then(Value::as_array)
            .ok_or_else(|| MemoryError::Other("invalid embed response: missing data".to_owned()))?;
        let mut out = Vec::with_capacity(data.len());
        for item in data {
            let embedding = item
                .get("embedding")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    MemoryError::Other("invalid embed response: missing embedding".to_owned())
                })?;
            let vector: Vec<f32> = embedding
                .iter()
                .map(|value| value.as_f64().unwrap_or(0.0) as f32)
                .collect();
            self.dim.store(vector.len(), Ordering::Relaxed);
            out.push(vector);
        }
        Ok(out)
    }
}

impl Embedder for HttpEmbedder {
    fn name(&self) -> &str {
        &self.name
    }

    fn identity(&self) -> &str {
        &self.identity
    }

    fn dim(&self) -> usize {
        self.dim.load(Ordering::Relaxed)
    }

    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, MemoryError> {
        let mut out = Vec::with_capacity(texts.len());
        for batch in texts.chunks(self.batch_size) {
            out.extend(self.embed_batch(batch)?);
        }
        Ok(out)
    }
}

/// null = keyword-only mode.
pub fn resilient_embedder(embedder: Option<Box<dyn Embedder>>) -> Option<Box<dyn Embedder>> {
    embedder.map(|inner| Box::new(ResilientEmbedder::new(inner)) as Box<dyn Embedder>)
}
