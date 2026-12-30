//! Live selection of the memory embedder and reranker from the current search settings.
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::config::{EmbeddingProvider, Embeddings, Reranker as RerankerConfig, RerankerProvider};

use super::embedder::{Embedder, HttpEmbedder, resilient_embedder};
use super::onnx_embedder::OnnxEmbedder;
use super::reranker::{HttpReranker, Reranker, resilient_reranker};
use super::reranker_local::LocalReranker;
use crate::memory::MemoryError;

pub type MemoryConfigSource = Arc<dyn Fn() -> (Embeddings, RerankerConfig) + Send + Sync>;

struct CachedModels {
    embeddings: Embeddings,
    reranker: RerankerConfig,
    embed_ready: bool,
    rerank_ready: bool,
    embedder: Arc<dyn Embedder>,
    reranker_model: Option<Arc<dyn Reranker>>,
}

/// Resolves and caches the effective embedder/reranker, rebuilding when settings or the local
/// model cache change. Local models are used once provisioned; HTTP providers are immediate.
pub struct LiveMemoryModels {
    data_dir: PathBuf,
    source: MemoryConfigSource,
    cache: Mutex<Option<CachedModels>>,
}

/// No embedder yet: search keeps its keyword lane and the vectors already stored stay as they are.
struct KeywordOnly;

impl Embedder for KeywordOnly {
    fn name(&self) -> &str {
        "off"
    }

    fn identity(&self) -> &str {
        ""
    }

    fn dim(&self) -> usize {
        0
    }

    fn cooling_down(&self) -> bool {
        true
    }

    fn embed(&self, _texts: &[String]) -> Result<Vec<Vec<f32>>, MemoryError> {
        Ok(Vec::new())
    }
}

fn wants_local_embedder(config: &Embeddings) -> bool {
    match config.provider {
        EmbeddingProvider::Http => false,
        EmbeddingProvider::Local => true,
        EmbeddingProvider::Auto => config.base_url.trim().is_empty(),
    }
}

fn wants_local_reranker(config: &RerankerConfig) -> bool {
    match config.provider {
        RerankerProvider::Off | RerankerProvider::Http => false,
        RerankerProvider::Local => true,
        RerankerProvider::Auto => config.base_url.trim().is_empty(),
    }
}

fn model_arg(model: &str) -> Option<&str> {
    let trimmed = model.trim();
    (!trimmed.is_empty()).then_some(trimmed)
}

fn local_embedder_ready(data_dir: &Path, config: &Embeddings) -> bool {
    wants_local_embedder(config)
        && OnnxEmbedder::new(data_dir, model_arg(&config.model)).is_cached()
}

fn local_reranker_ready(data_dir: &Path, config: &RerankerConfig) -> bool {
    wants_local_reranker(config)
        && LocalReranker::new(data_dir, model_arg(&config.model)).is_cached()
}

fn build_embedder(data_dir: &Path, config: &Embeddings, local_ready: bool) -> Arc<dyn Embedder> {
    let base_url = config.base_url.trim();
    let model = config.model.trim();
    let wants_http = match config.provider {
        EmbeddingProvider::Http => true,
        EmbeddingProvider::Auto => !base_url.is_empty(),
        EmbeddingProvider::Local => false,
    };
    if wants_http && !base_url.is_empty() && !model.is_empty() {
        let inner: Box<dyn Embedder> =
            Box::new(HttpEmbedder::new(base_url, model, &config.api_key));
        if let Some(inner) = resilient_embedder(Some(inner)) {
            return Arc::from(inner);
        }
    }
    if wants_local_embedder(config) && local_ready {
        let inner: Box<dyn Embedder> =
            Box::new(OnnxEmbedder::new(data_dir, model_arg(&config.model)));
        if let Some(inner) = resilient_embedder(Some(inner)) {
            return Arc::from(inner);
        }
    }
    Arc::new(KeywordOnly)
}

fn build_reranker(
    data_dir: &Path,
    config: &RerankerConfig,
    local_ready: bool,
) -> Option<Arc<dyn Reranker>> {
    let base_url = config.base_url.trim();
    let model = config.model.trim();
    let wants_http = match config.provider {
        RerankerProvider::Http => true,
        RerankerProvider::Auto => !base_url.is_empty(),
        RerankerProvider::Local | RerankerProvider::Off => false,
    };
    if wants_http && !base_url.is_empty() && !model.is_empty() {
        let inner: Box<dyn Reranker> =
            Box::new(HttpReranker::new(base_url, model, &config.api_key));
        return resilient_reranker(Some(inner)).map(Arc::from);
    }
    if wants_local_reranker(config) && local_ready {
        let inner: Box<dyn Reranker> =
            Box::new(LocalReranker::new(data_dir, model_arg(&config.model)));
        return resilient_reranker(Some(inner)).map(Arc::from);
    }
    None
}

impl LiveMemoryModels {
    pub fn new(data_dir: impl Into<PathBuf>, source: MemoryConfigSource) -> Self {
        LiveMemoryModels {
            data_dir: data_dir.into(),
            source,
            cache: Mutex::new(None),
        }
    }

    pub fn resolve(&self) -> (Arc<dyn Embedder>, Option<Arc<dyn Reranker>>) {
        let (embeddings, reranker) = (self.source)();
        let embed_ready = local_embedder_ready(&self.data_dir, &embeddings);
        let rerank_ready = local_reranker_ready(&self.data_dir, &reranker);
        let mut guard = self
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cached) = guard.as_ref()
            && cached.embeddings == embeddings
            && cached.reranker == reranker
            && cached.embed_ready == embed_ready
            && cached.rerank_ready == rerank_ready
        {
            return (cached.embedder.clone(), cached.reranker_model.clone());
        }
        let embedder = build_embedder(&self.data_dir, &embeddings, embed_ready);
        let reranker_model = build_reranker(&self.data_dir, &reranker, rerank_ready);
        let result = (embedder.clone(), reranker_model.clone());
        *guard = Some(CachedModels {
            embeddings,
            reranker,
            embed_ready,
            rerank_ready,
            embedder,
            reranker_model,
        });
        result
    }
}
