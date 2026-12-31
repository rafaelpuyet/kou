use std::path::Path;

use crate::memory::MemoryError;

use super::reranker::{DEFAULT_RERANKER_MODEL, RerankResult, Reranker};

/// In-process reranker wrapper; construction never touches the network.
pub struct LocalReranker {
    model: String,
    name: String,
    #[cfg(feature = "onnx")]
    inner: kou_local_runtime::reranker::LocalReranker,
    #[cfg(feature = "onnx")]
    cache_dir: std::path::PathBuf,
}

impl LocalReranker {
    pub fn new(data_dir: &Path, model: Option<&str>) -> Self {
        let model = model
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(DEFAULT_RERANKER_MODEL)
            .to_owned();
        let name = format!("local-rerank:{model}");
        #[cfg(feature = "onnx")]
        let (inner, cache_dir) = {
            kou_local_runtime::cache::configure_model_cache(data_dir);
            let cache_dir = kou_local_runtime::cache::models_root(data_dir);
            (build_local_reranker(&model, &cache_dir), cache_dir)
        };
        #[cfg(not(feature = "onnx"))]
        let _ = data_dir;
        LocalReranker {
            model,
            name,
            #[cfg(feature = "onnx")]
            inner,
            #[cfg(feature = "onnx")]
            cache_dir,
        }
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    pub fn is_cached(&self) -> bool {
        #[cfg(feature = "onnx")]
        {
            use kou_local_runtime::cache::{DEFAULT_REVISION, is_model_cached, model_dir};
            let Ok(spec) = reranker_spec(&self.model) else {
                return false;
            };
            let Ok(dir) = model_dir(&self.cache_dir, &self.model, DEFAULT_REVISION) else {
                return false;
            };
            spec.files.iter().all(|file| dir.join(file).is_file())
                && is_model_cached(&self.cache_dir, &self.model, DEFAULT_REVISION)
        }
        #[cfg(not(feature = "onnx"))]
        {
            false
        }
    }
}

#[cfg(feature = "onnx")]
fn reranker_weights_file(model: &str) -> String {
    use kou_local_runtime::cache::reranker_weights_file as weights_for;
    weights_for(model).unwrap_or("onnx/model.onnx").to_owned()
}

#[cfg(feature = "onnx")]
fn reranker_spec(model: &str) -> Result<kou_local_runtime::cache::ModelSpec, String> {
    let spec = kou_local_runtime::cache::ModelSpec::new(model, &reranker_weights_file(model));
    spec.validate().map_err(|error| error.to_string())?;
    Ok(spec)
}

#[cfg(feature = "onnx")]
fn build_local_reranker(
    model: &str,
    cache_dir: &Path,
) -> kou_local_runtime::reranker::LocalReranker {
    use std::sync::Arc;

    use kou_local_runtime::cache::{DEFAULT_REVISION, is_model_cached, model_dir};
    use kou_local_runtime::device::global_device_policy;
    use kou_local_runtime::reranker::onnx::load_onnx_reranker;
    use kou_local_runtime::reranker::{
        LocalReranker as RuntimeReranker, RerankEncoderLoader, RerankError,
    };

    let cache_root = cache_dir.to_path_buf();
    let loader: RerankEncoderLoader = Arc::new(move |name, device| {
        let spec = reranker_spec(name).map_err(RerankError::Load)?;
        let dir = model_dir(&cache_root, name, DEFAULT_REVISION)
            .map_err(|error| RerankError::Load(error.to_string()))?;
        let missing: Vec<&str> = spec
            .files
            .iter()
            .filter(|file| !dir.join(file).is_file())
            .map(String::as_str)
            .collect();
        if !missing.is_empty() || !is_model_cached(&cache_root, name, DEFAULT_REVISION) {
            let detail = if missing.is_empty() {
                format!("cached files in {} are incomplete", dir.display())
            } else {
                format!("missing {} in {}", missing.join(", "), dir.display())
            };
            return Err(RerankError::Load(format!(
                "model {name} is not downloaded ({detail})"
            )));
        }
        load_onnx_reranker(name, device)
    });
    RuntimeReranker::with_loader(model, loader, global_device_policy())
}

impl Reranker for LocalReranker {
    fn name(&self) -> &str {
        &self.name
    }

    fn rerank(
        &self,
        query: &str,
        documents: &[String],
        top_n: Option<usize>,
    ) -> Result<Vec<RerankResult>, MemoryError> {
        if documents.is_empty() {
            return Ok(Vec::new());
        }
        #[cfg(feature = "onnx")]
        {
            use kou_local_runtime::reranker::Reranker as _;
            self.inner
                .rerank(query, documents, top_n)
                .map(|results| {
                    results
                        .into_iter()
                        .map(|result| RerankResult {
                            index: result.index,
                            score: result.score,
                        })
                        .collect()
                })
                .map_err(|error| {
                    MemoryError::Other(format!("local reranker {}: {error}", self.model))
                })
        }
        #[cfg(not(feature = "onnx"))]
        {
            let _ = (query, top_n);
            Err(MemoryError::Other(
                "local model runtime disabled; build with the `onnx` feature".to_owned(),
            ))
        }
    }
}
