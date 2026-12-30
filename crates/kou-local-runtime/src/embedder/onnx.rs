use super::{EmbedError, EmbeddingBatch, FeatureExtractor, pool_and_normalize};
use crate::cache::{DEFAULT_EMBEDDING_MODEL, embedding_weights_file, get_model_cache_dir};
use crate::device::OnnxDevice;
use crate::download::{HttpTransport, ensure_model_cached};
use crate::onnx::{
    build_session, empty_past_inputs, has_input, has_output, output_f32, resolve_past_shape,
};
use ort::session::Session;
use ort::value::Tensor;
use std::fs;
use std::sync::Mutex;
use tokenizers::PaddingParams;
use tokenizers::tokenizer::Tokenizer;

const DEFAULT_MAX_LENGTH: usize = 32_768;
const NON_QUANTIZED_WEIGHTS: &str = "onnx/model.onnx";

/// Loads the feature-extraction model on the requested device. Downloading and cache
/// validation happen here; the caller retries on CPU and records the sticky fallback.
pub fn load_onnx_embedder(
    model: &str,
    device: OnnxDevice,
) -> Result<Box<dyn FeatureExtractor>, EmbedError> {
    let cache_root = get_model_cache_dir().ok_or(EmbedError::CacheNotConfigured)?;
    let weights_file = embedding_weights_file(model).unwrap_or(NON_QUANTIZED_WEIGHTS);
    let dir = ensure_model_cached(cache_root, model, weights_file, &HttpTransport)
        .map_err(|err| EmbedError::Download(err.to_string()))?;
    let max_length = fs::read(dir.join("config.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|config| {
            config
                .get("max_position_embeddings")
                .and_then(serde_json::Value::as_u64)
        })
        .map(|value| value as usize)
        .unwrap_or(DEFAULT_MAX_LENGTH);
    let mut tokenizer = Tokenizer::from_file(dir.join("tokenizer.json"))
        .map_err(|err| EmbedError::Load(format!("tokenizer: {err}")))?;
    tokenizer
        .with_truncation(Some(tokenizers::TruncationParams {
            max_length,
            ..Default::default()
        }))
        .map_err(|err| EmbedError::Load(format!("tokenizer truncation: {err}")))?;
    let pad_id = tokenizer
        .token_to_id("<|endoftext|>")
        .or_else(|| tokenizer.get_padding().map(|padding| padding.pad_id))
        .unwrap_or(0);
    let pad_token = tokenizer
        .id_to_token(pad_id)
        .unwrap_or_else(|| "<|endoftext|>".to_string());
    tokenizer.with_padding(Some(PaddingParams {
        strategy: tokenizers::PaddingStrategy::BatchLongest,
        pad_id,
        pad_token,
        ..Default::default()
    }));
    let session = build_session(&dir.join(weights_file), device).map_err(EmbedError::Load)?;
    let has_attention_mask = has_input(&session, "attention_mask");
    let has_token_type_ids = has_input(&session, "token_type_ids");
    let has_position_ids = has_input(&session, "position_ids");
    let past_inputs = empty_past_inputs(&session);
    let output_name = if has_output(&session, "last_hidden_state") {
        "last_hidden_state".to_string()
    } else {
        session
            .outputs()
            .first()
            .map(|output| output.name().to_string())
            .ok_or_else(|| EmbedError::Load("model has no outputs".to_string()))?
    };
    Ok(Box::new(OnnxFeatureExtractor {
        model: model.to_string(),
        session: Mutex::new(session),
        tokenizer,
        has_attention_mask,
        has_token_type_ids,
        has_position_ids,
        past_inputs,
        output_name,
    }))
}

struct OnnxFeatureExtractor {
    model: String,
    session: Mutex<Session>,
    tokenizer: Tokenizer,
    has_attention_mask: bool,
    has_token_type_ids: bool,
    has_position_ids: bool,
    past_inputs: Vec<(String, Vec<i64>)>,
    output_name: String,
}

impl FeatureExtractor for OnnxFeatureExtractor {
    fn extract(&self, texts: &[String]) -> Result<EmbeddingBatch, EmbedError> {
        if texts.is_empty() {
            return Ok(EmbeddingBatch {
                data: Vec::new(),
                dims: vec![0, 0],
            });
        }
        let inputs: Vec<&str> = texts.iter().map(String::as_str).collect();
        let encodings = self
            .tokenizer
            .encode_batch(inputs, true)
            .map_err(|err| EmbedError::Tokenize(err.to_string()))?;
        let batch = encodings.len();
        let seq = encodings
            .iter()
            .map(|encoding| encoding.get_ids().len())
            .max()
            .unwrap_or(0);
        if batch == 0 || seq == 0 {
            return Err(EmbedError::EmptyTensor(self.model.clone()));
        }
        let mut input_ids = Vec::with_capacity(batch * seq);
        let mut attention_mask = Vec::with_capacity(batch * seq);
        for encoding in &encodings {
            let ids = encoding.get_ids();
            let mask = encoding.get_attention_mask();
            if ids.len() != seq || mask.len() != seq {
                return Err(EmbedError::Shape(
                    "tokenizer did not pad the batch to a rectangular shape".to_string(),
                ));
            }
            input_ids.extend(ids.iter().map(|&id| i64::from(id)));
            attention_mask.extend(mask.iter().map(|&value| i64::from(value)));
        }
        let mask_u32: Vec<u32> = attention_mask.iter().map(|&value| value as u32).collect();
        let mut run_inputs = ort::inputs![
            "input_ids" => Tensor::from_array(([batch, seq], input_ids))
                .map_err(|err| EmbedError::Inference(err.to_string()))?
        ];
        if self.has_attention_mask {
            run_inputs.push((
                "attention_mask".into(),
                Tensor::from_array(([batch, seq], attention_mask))
                    .map_err(|err| EmbedError::Inference(err.to_string()))?
                    .into(),
            ));
        }
        if self.has_token_type_ids {
            run_inputs.push((
                "token_type_ids".into(),
                Tensor::from_array(([batch, seq], vec![0i64; batch * seq]))
                    .map_err(|err| EmbedError::Inference(err.to_string()))?
                    .into(),
            ));
        }
        if self.has_position_ids {
            let positions: Vec<i64> = (0..seq as i64).cycle().take(batch * seq).collect();
            run_inputs.push((
                "position_ids".into(),
                Tensor::from_array(([batch, seq], positions))
                    .map_err(|err| EmbedError::Inference(err.to_string()))?
                    .into(),
            ));
        }
        for (name, shape) in &self.past_inputs {
            let dims = resolve_past_shape(shape, batch);
            run_inputs.push((
                name.clone().into(),
                Tensor::from_array((dims, Vec::<f32>::new()))
                    .map_err(|err| EmbedError::Inference(err.to_string()))?
                    .into(),
            ));
        }
        let mut session = self.session.lock().unwrap_or_else(|err| err.into_inner());
        let outputs = session
            .run(run_inputs)
            .map_err(|err| EmbedError::Inference(err.to_string()))?;
        let (dims, hidden) =
            output_f32(&outputs, &self.output_name).map_err(EmbedError::Inference)?;
        if dims.len() != 3 || dims[0] != batch || dims[1] != seq {
            return Err(EmbedError::Shape(format!(
                "expected logits [{batch}, {seq}, hidden], got {dims:?}"
            )));
        }
        let hidden_size = dims[2];
        let data = pool_and_normalize(hidden, &mask_u32, batch, seq, hidden_size)?;
        Ok(EmbeddingBatch {
            data,
            dims: vec![batch, hidden_size],
        })
    }
}

/// Default model repo name, re-exported for callers configuring the loader.
pub const DEFAULT_MODEL: &str = DEFAULT_EMBEDDING_MODEL;
