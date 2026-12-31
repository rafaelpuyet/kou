#[cfg(feature = "onnx")]
pub mod onnx;

use crate::cache::{DEFAULT_RERANKER_MODEL, DEFAULT_RERANKER_SIZE_MB};
use crate::device::{DevicePolicy, OnnxDevice, global_device_policy};
use crate::lane::lock_lane;
use crate::slot::ModelSlot;
use std::sync::Arc;
use thiserror::Error;

/// Answers "yes"/"no" per pair instead of a cross-encoder score; causal-LM build.
pub const DEFAULT_RERANKER_SIZE_HINT_MB: u32 = DEFAULT_RERANKER_SIZE_MB;
/// Chunks are capped at 1300 chars; 512 tokens keeps prompt, query and most chunks whole.
pub const MAX_RERANK_TOKENS: usize = 512;

const RERANK_INSTRUCTION: &str =
    "Given a web search query, retrieve relevant passages that answer the query";
const PROMPT_PREFIX: &str = "<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be \"yes\" or \"no\".<|im_end|>\n<|im_start|>user\n<Instruct>: ";
const PROMPT_SUFFIX: &str = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n";

#[derive(Debug, Error)]
pub enum RerankError {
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
    #[error("reranker {0} has no distinct \"yes\"/\"no\" answer tokens")]
    MissingAnswerTokens(String),
    #[error("tokenization failed: {0}")]
    Tokenize(String),
    #[error("inference failed: {0}")]
    Inference(String),
}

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
    ) -> Result<Vec<RerankResult>, RerankError>;
}

/// Flat `[batch, seq, vocab]` logits of a causal LM.
#[derive(Debug, Clone, PartialEq)]
pub struct RerankLogits {
    pub data: Vec<f32>,
    pub dims: Vec<usize>,
}

/// Token ids and attention mask padded to the batch maximum, flat `[batch, seq]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenizedInput {
    pub input_ids: Vec<i64>,
    pub attention_mask: Vec<i64>,
    pub dims: [usize; 2],
}

pub trait RerankEncoder: Send + Sync {
    fn encode_prompt(&self, prompt: &str) -> Result<TokenizedInput, RerankError>;
    fn logits(&self, input: &TokenizedInput) -> Result<RerankLogits, RerankError>;
    /// Token id the model answers "yes" (relevant) with.
    fn yes_id(&self) -> u32;
    /// Token id the model answers "no" with.
    fn no_id(&self) -> u32;
}

pub type RerankEncoderLoader =
    Arc<dyn Fn(&str, OnnxDevice) -> Result<Box<dyn RerankEncoder>, RerankError> + Send + Sync>;

pub fn backend_unavailable(
    _model: &str,
    _device: OnnxDevice,
) -> Result<Box<dyn RerankEncoder>, RerankError> {
    Err(RerankError::BackendUnavailable)
}

pub fn default_reranker_loader() -> RerankEncoderLoader {
    #[cfg(feature = "onnx")]
    {
        Arc::new(onnx::load_onnx_reranker)
    }
    #[cfg(not(feature = "onnx"))]
    {
        Arc::new(backend_unavailable)
    }
}

/// Exact chat-formatted scoring prompt used for every query/document pair.
pub fn rerank_prompt(query: &str, document: &str) -> String {
    format!(
        "{PROMPT_PREFIX}{RERANK_INSTRUCTION}\n\n<Query>: {query}\n\n<Document>: {document}{PROMPT_SUFFIX}"
    )
}

/// P("yes") per row from the last position: `sigmoid(logit[yes] - logit[no])`.
pub fn yes_probability(logits: &RerankLogits, yes_id: usize, no_id: usize) -> Vec<f32> {
    let batch = logits.dims.first().copied().unwrap_or(0);
    let seq = logits.dims.get(1).copied().unwrap_or(0);
    let vocab = logits.dims.get(2).copied().unwrap_or(0);
    let mut out = Vec::with_capacity(batch);
    for row in 0..batch {
        let (yes, no) = if seq > 0 && vocab > 0 {
            let last = (row * seq + (seq - 1)) * vocab;
            (
                logits.data.get(last + yes_id).copied().unwrap_or(0.0),
                logits.data.get(last + no_id).copied().unwrap_or(0.0),
            )
        } else {
            (0.0, 0.0)
        };
        let probability = if yes >= no {
            1.0 / (1.0 + (-(yes - no) as f64).exp())
        } else {
            let diff = (yes - no) as f64;
            diff.exp() / (1.0 + diff.exp())
        };
        out.push(probability as f32);
    }
    out
}

/// Orders documents by descending score, keeping original order for ties, then applies topN.
pub fn rank_documents(scores: &[f32], top_n: Option<usize>) -> Vec<RerankResult> {
    let mut ranked: Vec<RerankResult> = scores
        .iter()
        .enumerate()
        .map(|(index, score)| RerankResult {
            index,
            score: *score,
        })
        .collect();
    ranked.sort_by(|a, b| b.score.total_cmp(&a.score));
    match top_n {
        Some(limit) => ranked.into_iter().take(limit).collect(),
        None => ranked,
    }
}

pub fn default_reranker_size_mb(model: &str) -> u32 {
    if model == DEFAULT_RERANKER_MODEL {
        DEFAULT_RERANKER_SIZE_MB
    } else {
        0
    }
}

/// Downloads on the first `rerank()` and evicts after idle TTL; construction never touches the network.
pub struct LocalReranker {
    model: String,
    name: String,
    loader: RerankEncoderLoader,
    policy: Arc<DevicePolicy>,
    slot: ModelSlot<Box<dyn RerankEncoder>>,
}

impl Default for LocalReranker {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalReranker {
    pub fn new() -> Self {
        Self::with_model(None)
    }

    pub fn with_model(model: Option<&str>) -> Self {
        let model = resolve_reranker_model(model);
        Self::with_loader(&model, default_reranker_loader(), global_device_policy())
    }

    pub fn with_loader(
        model: &str,
        loader: RerankEncoderLoader,
        policy: Arc<DevicePolicy>,
    ) -> Self {
        let model = resolve_reranker_model(Some(model));
        let lane = format!("reranker:{model}");
        let name = format!("local-rerank:{model}");
        Self {
            model,
            name,
            loader,
            policy,
            slot: ModelSlot::new(lane),
        }
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    pub fn is_loaded(&self) -> bool {
        self.slot.loaded()
    }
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
    ) -> Result<Vec<RerankResult>, RerankError> {
        if documents.is_empty() {
            return Ok(Vec::new());
        }
        let lane = format!("reranker:{}", self.model);
        let device = self.policy.device_for(&lane);
        let release = self.slot.hold();
        let encoder = match self.slot.get(|| (self.loader)(&self.model, device)) {
            Ok(encoder) => encoder,
            Err(_) if device == OnnxDevice::Auto => {
                self.policy.fall_back_to_cpu(&lane);
                self.slot
                    .get(|| (self.loader)(&self.model, OnnxDevice::Cpu))?
            }
            Err(err) => return Err(err),
        };
        let result = (|| {
            let _inference = lock_lane(&lane);
            let mut scores = Vec::with_capacity(documents.len());
            // One document per forward pass: `[batch, seq, vocab]` logits over Qwen's
            // vocabulary would ask ONNX for gigabytes at once, and padding moves the scores.
            for document in documents {
                let input = encoder.encode_prompt(&rerank_prompt(query, document))?;
                let logits = encoder.logits(&input)?;
                let probability =
                    yes_probability(&logits, encoder.yes_id() as usize, encoder.no_id() as usize)
                        .first()
                        .copied()
                        .unwrap_or(0.0);
                scores.push(probability);
            }
            Ok(rank_documents(&scores, top_n))
        })();
        if result.is_err() {
            self.policy.fall_back_to_cpu(&lane);
            self.slot.evict();
        }
        drop(encoder);
        drop(release);
        result
    }
}

pub(crate) fn resolve_reranker_model(model: Option<&str>) -> String {
    model
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_RERANKER_MODEL)
        .to_string()
}
