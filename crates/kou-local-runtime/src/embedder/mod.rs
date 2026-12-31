#[cfg(feature = "onnx")]
pub mod onnx;

use crate::cache::{DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_SIZE_MB};
use crate::device::{DevicePolicy, OnnxDevice, global_device_policy};
use crate::lane::lock_lane;
use crate::slot::ModelSlot;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use thiserror::Error;

/// Expected embedding width of the default Qwen3-Embedding-0.6B model.
pub const DEFAULT_EMBEDDING_DIM: usize = 1024;
/// Texts per ONNX pass; large batches exhaust DirectML memory on long files.
pub const LOCAL_EMBED_BATCH_SIZE: usize = 4;
/// On CPU a pass is synchronous; two texts stay under a short health-check timeout.
pub const LOCAL_EMBED_CPU_BATCH_SIZE: usize = 2;

#[derive(Debug, Error)]
pub enum EmbedError {
    #[error("ONNX backend is not enabled; build with the `onnx` feature")]
    BackendUnavailable,
    #[error("model cache is not configured")]
    CacheNotConfigured,
    #[error("invalid model cache path: {0}")]
    Cache(String),
    #[error("model load failed: {0}")]
    Load(String),
    #[error("model download failed: {0}")]
    Download(String),
    #[error("tokenization failed: {0}")]
    Tokenize(String),
    #[error("embedder {0} returned an empty tensor")]
    EmptyTensor(String),
    #[error("embedder tensor shape mismatch: {0}")]
    Shape(String),
    #[error("inference failed: {0}")]
    Inference(String),
}

pub trait Embedder: Send + Sync {
    fn name(&self) -> &str;
    /// Also pins the endpoint or model, so two backends serving the same model never share vectors.
    fn identity(&self) -> &str;
    /// Zero until the first successful embed call.
    fn dim(&self) -> usize;
    fn cooling_down(&self) -> bool {
        false
    }
    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError>;
}

/// Output of one feature-extraction pass: flat `[batch, dim]` rows, already mean-pooled
/// with the attention mask and L2-normalized.
#[derive(Debug, Clone, PartialEq)]
pub struct EmbeddingBatch {
    pub data: Vec<f32>,
    pub dims: Vec<usize>,
}

pub trait FeatureExtractor: Send + Sync {
    fn extract(&self, texts: &[String]) -> Result<EmbeddingBatch, EmbedError>;
}

pub type EmbedderLoader =
    Arc<dyn Fn(&str, OnnxDevice) -> Result<Box<dyn FeatureExtractor>, EmbedError> + Send + Sync>;

/// No ONNX backend was compiled in: loading fails cleanly so callers can keep the
/// keyword-only path instead of aborting.
pub fn backend_unavailable(
    _model: &str,
    _device: OnnxDevice,
) -> Result<Box<dyn FeatureExtractor>, EmbedError> {
    Err(EmbedError::BackendUnavailable)
}

pub fn default_embedder_loader() -> EmbedderLoader {
    #[cfg(feature = "onnx")]
    {
        Arc::new(onnx::load_onnx_embedder)
    }
    #[cfg(not(feature = "onnx"))]
    {
        Arc::new(backend_unavailable)
    }
}

/// Mean-pools token states over the positions whose attention mask is non-zero.
/// `hidden` is flat `[batch, seq, hidden_size]`; returns flat `[batch, hidden_size]`.
pub fn mean_pool(
    hidden: &[f32],
    attention_mask: &[u32],
    batch: usize,
    seq: usize,
    hidden_size: usize,
) -> Result<Vec<f32>, EmbedError> {
    let tokens = batch
        .checked_mul(seq)
        .ok_or_else(|| EmbedError::Shape("batch * seq overflows".to_string()))?;
    let states = tokens
        .checked_mul(hidden_size)
        .ok_or_else(|| EmbedError::Shape("batch * seq * hidden overflows".to_string()))?;
    if attention_mask.len() != tokens || hidden.len() != states {
        return Err(EmbedError::Shape(format!(
            "expected mask[{tokens}] and hidden[{states}], got mask[{}] and hidden[{}]",
            attention_mask.len(),
            hidden.len()
        )));
    }
    if batch == 0 || hidden_size == 0 {
        return Ok(Vec::new());
    }
    let mut pooled = vec![0.0f32; batch * hidden_size];
    for row in 0..batch {
        let mut count = 0usize;
        for token in 0..seq {
            if attention_mask[row * seq + token] == 0 {
                continue;
            }
            count += 1;
            let source = (row * seq + token) * hidden_size;
            let target = row * hidden_size;
            for index in 0..hidden_size {
                pooled[target + index] += hidden[source + index];
            }
        }
        if count > 0 {
            let divisor = count as f32;
            for value in &mut pooled[row * hidden_size..(row + 1) * hidden_size] {
                *value /= divisor;
            }
        }
    }
    Ok(pooled)
}

pub fn l2_normalize(vector: &mut [f32]) {
    let norm = vector.iter().map(|value| value * value).sum::<f32>().sqrt();
    if norm > 0.0 {
        for value in vector {
            *value /= norm;
        }
    }
}

pub fn normalize_rows(rows: &mut [f32], dim: usize) {
    if dim == 0 {
        return;
    }
    for row in rows.chunks_exact_mut(dim) {
        l2_normalize(row);
    }
}

/// Mean pooling over the attention mask followed by per-row L2 normalization.
pub fn pool_and_normalize(
    hidden: &[f32],
    attention_mask: &[u32],
    batch: usize,
    seq: usize,
    hidden_size: usize,
) -> Result<Vec<f32>, EmbedError> {
    let mut pooled = mean_pool(hidden, attention_mask, batch, seq, hidden_size)?;
    normalize_rows(&mut pooled, hidden_size);
    Ok(pooled)
}

/// Downloads on first `embed()` and evicts after idle TTL; construction never touches the network.
pub struct LocalEmbedder {
    model: String,
    name: String,
    identity: String,
    batch_size: usize,
    loader: EmbedderLoader,
    policy: Arc<DevicePolicy>,
    slot: ModelSlot<Box<dyn FeatureExtractor>>,
    dim: AtomicUsize,
}

impl Default for LocalEmbedder {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalEmbedder {
    pub fn new() -> Self {
        Self::with_model(None)
    }

    pub fn with_model(model: Option<&str>) -> Self {
        let model = resolve_model(model);
        Self::with_loader(
            &model,
            LOCAL_EMBED_BATCH_SIZE,
            default_embedder_loader(),
            global_device_policy(),
        )
    }

    pub fn with_loader(
        model: &str,
        batch_size: usize,
        loader: EmbedderLoader,
        policy: Arc<DevicePolicy>,
    ) -> Self {
        let model = resolve_model(Some(model));
        let lane = format!("embedder:{model}");
        Self {
            name: format!("local:{model}"),
            identity: format!("local:{model}"),
            model,
            batch_size: batch_size.max(1),
            loader,
            policy,
            slot: ModelSlot::new(lane),
            dim: AtomicUsize::new(0),
        }
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    pub fn is_loaded(&self) -> bool {
        self.slot.loaded()
    }
}

impl Embedder for LocalEmbedder {
    fn name(&self) -> &str {
        &self.name
    }

    fn identity(&self) -> &str {
        &self.identity
    }

    fn dim(&self) -> usize {
        self.dim.load(Ordering::Relaxed)
    }

    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let lane = format!("embedder:{}", self.model);
        let device = self.policy.device_for(&lane);
        let batch_size = if device == OnnxDevice::Cpu {
            self.batch_size.min(LOCAL_EMBED_CPU_BATCH_SIZE)
        } else {
            self.batch_size
        };
        let release = self.slot.hold();
        let extractor = match self.slot.get(|| (self.loader)(&self.model, device)) {
            Ok(extractor) => extractor,
            Err(_) if device == OnnxDevice::Auto => {
                self.policy.fall_back_to_cpu(&lane);
                self.slot
                    .get(|| (self.loader)(&self.model, OnnxDevice::Cpu))?
            }
            Err(err) => return Err(err),
        };
        let result = (|| {
            let _inference = lock_lane(&lane);
            let mut vectors = Vec::with_capacity(texts.len());
            for batch in texts.chunks(batch_size) {
                let output = extractor.extract(batch)?;
                let dim = output.dims.last().copied().unwrap_or(0);
                if output.dims.len() < 2 || dim == 0 {
                    return Err(EmbedError::EmptyTensor(self.model.clone()));
                }
                let expected = batch
                    .len()
                    .checked_mul(dim)
                    .ok_or_else(|| EmbedError::Shape("embedding batch is too large".to_string()))?;
                if output.data.len() != expected {
                    return Err(EmbedError::Shape(format!(
                        "expected {expected} values for {} texts of width {dim}, got {}",
                        batch.len(),
                        output.data.len()
                    )));
                }
                self.dim.store(dim, Ordering::Relaxed);
                for row in 0..batch.len() {
                    vectors.push(output.data[row * dim..(row + 1) * dim].to_vec());
                }
            }
            Ok(vectors)
        })();
        if result.is_err() {
            self.policy.fall_back_to_cpu(&lane);
            self.slot.evict();
        }
        drop(extractor);
        drop(release);
        result
    }
}

pub(crate) fn resolve_model(model: Option<&str>) -> String {
    model
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_EMBEDDING_MODEL)
        .to_string()
}

pub fn default_embedding_size_mb(model: &str) -> u32 {
    if model == DEFAULT_EMBEDDING_MODEL {
        DEFAULT_EMBEDDING_SIZE_MB
    } else {
        0
    }
}
