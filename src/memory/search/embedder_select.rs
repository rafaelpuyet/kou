use std::path::Path;

use crate::config::{EmbeddingProvider, Embeddings};
use crate::memory::MemoryError;

use super::embedder::{Embedder, HashingEmbedder, HttpEmbedder, resilient_embedder};
use super::onnx_embedder::OnnxEmbedder;

const DEFAULT_HASHING_DIM: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmbedderKind {
    Onnx,
    Hashing,
    Http,
}

pub enum EmbedderChoice {
    Onnx(OnnxEmbedder),
    Hashing(HashingEmbedder),
    Http(HttpEmbedder),
}

impl std::fmt::Debug for EmbedderChoice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("EmbedderChoice").field(&self.kind()).finish()
    }
}

impl EmbedderChoice {
    /// Legacy selector used by the current tool wiring: local ONNX when cached, otherwise the
    /// local hash embedder. Kept tolerant so incomplete HTTP configs fall back to hashing.
    pub fn from_config(config: &Embeddings, data_dir: &Path) -> Self {
        let wants_local = match config.provider {
            EmbeddingProvider::Local => true,
            EmbeddingProvider::Auto => config.base_url.trim().is_empty(),
            EmbeddingProvider::Http => false,
        };
        if wants_local {
            let model = config.model.trim();
            if let Some(embedder) =
                local_onnx_candidate((!model.is_empty()).then_some(model), data_dir)
            {
                return EmbedderChoice::Onnx(embedder);
            }
        }
        EmbedderChoice::Hashing(HashingEmbedder::new(DEFAULT_HASHING_DIM))
    }

    pub fn from_provider(
        provider: EmbeddingProvider,
        model: Option<&str>,
        data_dir: &Path,
    ) -> Self {
        if matches!(provider, EmbeddingProvider::Local | EmbeddingProvider::Auto)
            && let Some(embedder) = local_onnx_candidate(model, data_dir)
        {
            return EmbedderChoice::Onnx(embedder);
        }
        EmbedderChoice::Hashing(HashingEmbedder::new(DEFAULT_HASHING_DIM))
    }

    pub fn kind(&self) -> EmbedderKind {
        match self {
            EmbedderChoice::Onnx(_) => EmbedderKind::Onnx,
            EmbedderChoice::Hashing(_) => EmbedderKind::Hashing,
            EmbedderChoice::Http(_) => EmbedderKind::Http,
        }
    }

    pub fn into_embedder(self) -> Box<dyn Embedder> {
        match self {
            EmbedderChoice::Onnx(embedder) => Box::new(embedder),
            EmbedderChoice::Hashing(embedder) => Box::new(embedder),
            EmbedderChoice::Http(embedder) => Box::new(embedder),
        }
    }
}

impl Embedder for EmbedderChoice {
    fn name(&self) -> &str {
        match self {
            EmbedderChoice::Onnx(embedder) => embedder.name(),
            EmbedderChoice::Hashing(embedder) => embedder.name(),
            EmbedderChoice::Http(embedder) => embedder.name(),
        }
    }

    fn identity(&self) -> &str {
        match self {
            EmbedderChoice::Onnx(embedder) => embedder.identity(),
            EmbedderChoice::Hashing(embedder) => embedder.identity(),
            EmbedderChoice::Http(embedder) => embedder.identity(),
        }
    }

    fn dim(&self) -> usize {
        match self {
            EmbedderChoice::Onnx(embedder) => embedder.dim(),
            EmbedderChoice::Hashing(embedder) => embedder.dim(),
            EmbedderChoice::Http(embedder) => embedder.dim(),
        }
    }

    fn cooling_down(&self) -> bool {
        match self {
            EmbedderChoice::Onnx(embedder) => embedder.cooling_down(),
            EmbedderChoice::Hashing(embedder) => embedder.cooling_down(),
            EmbedderChoice::Http(embedder) => embedder.cooling_down(),
        }
    }

    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, MemoryError> {
        match self {
            EmbedderChoice::Onnx(embedder) => embedder.embed(texts),
            EmbedderChoice::Hashing(embedder) => embedder.embed(texts),
            EmbedderChoice::Http(embedder) => embedder.embed(texts),
        }
    }
}

fn local_choice(model: Option<&str>, data_dir: &Path) -> EmbedderChoice {
    #[cfg(feature = "onnx")]
    {
        EmbedderChoice::Onnx(OnnxEmbedder::new(data_dir, model))
    }
    #[cfg(not(feature = "onnx"))]
    {
        let _ = (model, data_dir);
        EmbedderChoice::Hashing(HashingEmbedder::new(DEFAULT_HASHING_DIM))
    }
}

/// Provider selector: local ONNX, HTTP endpoint, or null when `auto` has an endpoint
/// without a model.
pub fn embedder_from_config(
    config: &Embeddings,
    data_dir: &Path,
) -> Result<Option<EmbedderChoice>, MemoryError> {
    let base_url = config.base_url.trim();
    let model = config.model.trim();
    let model_opt = (!model.is_empty()).then_some(model);
    match config.provider {
        EmbeddingProvider::Local => Ok(Some(local_choice(model_opt, data_dir))),
        EmbeddingProvider::Http => {
            if base_url.is_empty() {
                return Err(MemoryError::invalid(
                    "embeddings.provider is \"http\" but embeddings.baseUrl is empty",
                ));
            }
            if model.is_empty() {
                return Err(MemoryError::invalid(
                    "embeddings.provider is \"http\" but embeddings.model is empty",
                ));
            }
            Ok(Some(EmbedderChoice::Http(HttpEmbedder::new(
                base_url,
                model,
                &config.api_key,
            ))))
        }
        EmbeddingProvider::Auto => {
            if base_url.is_empty() {
                Ok(Some(local_choice(model_opt, data_dir)))
            } else if model.is_empty() {
                Ok(None)
            } else {
                Ok(Some(EmbedderChoice::Http(HttpEmbedder::new(
                    base_url,
                    model,
                    &config.api_key,
                ))))
            }
        }
    }
}

pub fn build_configured_embedder(
    config: &Embeddings,
    data_dir: &Path,
) -> Result<Option<Box<dyn Embedder>>, MemoryError> {
    Ok(embedder_from_config(config, data_dir)?.map(EmbedderChoice::into_embedder))
}

/// Wraps the configured embedder in the five-minute cooldown fallback.
pub fn resilient_embedder_from_config(
    config: &Embeddings,
    data_dir: &Path,
) -> Result<Option<Box<dyn Embedder>>, MemoryError> {
    let configured = embedder_from_config(config, data_dir)?.map(EmbedderChoice::into_embedder);
    Ok(resilient_embedder(configured))
}

pub fn select_embedder(config: &Embeddings, data_dir: &Path) -> EmbedderChoice {
    EmbedderChoice::from_config(config, data_dir)
}

pub fn build_embedder(config: &Embeddings, data_dir: &Path) -> Box<dyn Embedder> {
    EmbedderChoice::from_config(config, data_dir).into_embedder()
}

fn local_onnx_candidate(model: Option<&str>, data_dir: &Path) -> Option<OnnxEmbedder> {
    #[cfg(feature = "onnx")]
    {
        let embedder = OnnxEmbedder::new(data_dir, model);
        if embedder.is_cached() {
            return Some(embedder);
        }
        None
    }
    #[cfg(not(feature = "onnx"))]
    {
        let _ = (model, data_dir);
        None
    }
}
