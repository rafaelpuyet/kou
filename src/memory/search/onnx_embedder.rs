use std::path::{Path, PathBuf};

use crate::memory::MemoryError;

use super::embedder::Embedder;

pub const DEFAULT_ONNX_MODEL: &str = "onnx-community/Qwen3-Embedding-0.6B-ONNX";
pub const DEFAULT_ONNX_REVISION: &str = "main";
const DEFAULT_ONNX_DIM: usize = 1024;

#[cfg(feature = "onnx")]
const FALLBACK_WEIGHTS: &str = "onnx/model.onnx";

pub struct OnnxEmbedder {
    model: String,
    identity: String,
    cache_dir: PathBuf,
    expected_dim: usize,
    #[cfg(feature = "onnx")]
    inner: kou_local_runtime::embedder::LocalEmbedder,
}

impl OnnxEmbedder {
    pub fn new(data_dir: &Path, model: Option<&str>) -> Self {
        let model = resolve_model(model);
        let identity = format!("local:{model}");
        let expected_dim = if model == DEFAULT_ONNX_MODEL {
            DEFAULT_ONNX_DIM
        } else {
            0
        };
        #[cfg(feature = "onnx")]
        let cache_dir = {
            kou_local_runtime::cache::configure_model_cache(data_dir);
            kou_local_runtime::cache::models_root(data_dir)
        };
        #[cfg(not(feature = "onnx"))]
        let cache_dir = data_dir.join("models");
        #[cfg(feature = "onnx")]
        let inner = build_local_embedder(&model, &cache_dir);
        Self {
            model,
            identity,
            cache_dir,
            expected_dim,
            #[cfg(feature = "onnx")]
            inner,
        }
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    pub fn cache_dir(&self) -> &Path {
        &self.cache_dir
    }

    pub fn is_cached(&self) -> bool {
        #[cfg(feature = "onnx")]
        {
            use kou_local_runtime::cache::{is_model_cached, model_dir};
            let Ok(spec) = embedding_spec(&self.model) else {
                return false;
            };
            let Ok(dir) = model_dir(&self.cache_dir, &self.model, DEFAULT_ONNX_REVISION) else {
                return false;
            };
            spec.files.iter().all(|file| dir.join(file).is_file())
                && is_model_cached(&self.cache_dir, &self.model, DEFAULT_ONNX_REVISION)
        }
        #[cfg(not(feature = "onnx"))]
        {
            false
        }
    }
}

impl Embedder for OnnxEmbedder {
    fn name(&self) -> &str {
        &self.identity
    }

    fn identity(&self) -> &str {
        &self.identity
    }

    fn dim(&self) -> usize {
        #[cfg(feature = "onnx")]
        {
            use kou_local_runtime::embedder::Embedder as _;
            let reported = self.inner.dim();
            if reported > 0 {
                reported
            } else {
                self.expected_dim
            }
        }
        #[cfg(not(feature = "onnx"))]
        {
            self.expected_dim
        }
    }

    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, MemoryError> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        #[cfg(feature = "onnx")]
        {
            use kou_local_runtime::embedder::Embedder as _;
            self.inner.embed(texts).map_err(|error| {
                MemoryError::Other(format!("local embedding model {}: {error}", self.model))
            })
        }
        #[cfg(not(feature = "onnx"))]
        {
            let _ = texts;
            Err(MemoryError::Other(
                "local model runtime disabled; build with the `onnx` feature".to_owned(),
            ))
        }
    }
}

fn resolve_model(model: Option<&str>) -> String {
    model
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_ONNX_MODEL)
        .to_owned()
}

#[cfg(feature = "onnx")]
fn embedding_spec(model: &str) -> Result<kou_local_runtime::cache::ModelSpec, String> {
    use kou_local_runtime::cache::{ModelSpec, embedding_weights_file};
    let weights = embedding_weights_file(model).unwrap_or(FALLBACK_WEIGHTS);
    let spec = ModelSpec::new(model, weights);
    spec.validate().map_err(|error| error.to_string())?;
    Ok(spec)
}

#[cfg(feature = "onnx")]
fn build_local_embedder(
    model: &str,
    cache_dir: &Path,
) -> kou_local_runtime::embedder::LocalEmbedder {
    use std::sync::Arc;

    use kou_local_runtime::cache::{is_model_cached, model_dir};
    use kou_local_runtime::device::global_device_policy;
    use kou_local_runtime::embedder::onnx::load_onnx_embedder;
    use kou_local_runtime::embedder::{
        EmbedError, EmbedderLoader, LOCAL_EMBED_BATCH_SIZE, LocalEmbedder,
    };

    let cache_root = cache_dir.to_path_buf();
    let loader: EmbedderLoader = Arc::new(move |name, device| {
        let spec = embedding_spec(name).map_err(EmbedError::Load)?;
        let dir = model_dir(&cache_root, name, DEFAULT_ONNX_REVISION)
            .map_err(|error| EmbedError::Load(error.to_string()))?;
        let missing: Vec<&str> = spec
            .files
            .iter()
            .filter(|file| !dir.join(file).is_file())
            .map(String::as_str)
            .collect();
        if !missing.is_empty() || !is_model_cached(&cache_root, name, DEFAULT_ONNX_REVISION) {
            let detail = if missing.is_empty() {
                format!("cached files in {} are incomplete", dir.display())
            } else {
                format!("missing {} in {}", missing.join(", "), dir.display())
            };
            return Err(EmbedError::Load(format!(
                "model {name} is not downloaded ({detail})"
            )));
        }
        load_onnx_embedder(name, device)
    });
    LocalEmbedder::with_loader(
        model,
        LOCAL_EMBED_BATCH_SIZE,
        loader,
        global_device_policy(),
    )
}
