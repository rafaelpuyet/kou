use super::{MAX_RERANK_TOKENS, RerankEncoder, RerankError, RerankLogits, TokenizedInput};
use crate::cache::{get_model_cache_dir, reranker_weights_file};
use crate::device::OnnxDevice;
use crate::download::{HttpTransport, ensure_model_cached};
use crate::onnx::{
    build_session, empty_past_inputs, has_input, has_output, output_f32, resolve_past_shape,
};
use ort::session::Session;
use ort::value::Tensor;
use std::sync::Mutex;
use tokenizers::TruncationParams;
use tokenizers::tokenizer::Tokenizer;

const NON_QUANTIZED_WEIGHTS: &str = "onnx/model.onnx";

/// Loads the causal-LM reranker on the requested device. The caller retries on CPU and
/// records the sticky fallback when the preferred device fails.
pub fn load_onnx_reranker(
    model: &str,
    device: OnnxDevice,
) -> Result<Box<dyn RerankEncoder>, RerankError> {
    let cache_root = get_model_cache_dir().ok_or(RerankError::CacheNotConfigured)?;
    let weights_file = reranker_weights_file(model).unwrap_or(NON_QUANTIZED_WEIGHTS);
    let dir = ensure_model_cached(cache_root, model, weights_file, &HttpTransport)
        .map_err(|err| RerankError::Download(err.to_string()))?;
    let mut tokenizer = Tokenizer::from_file(dir.join("tokenizer.json"))
        .map_err(|err| RerankError::Load(format!("tokenizer: {err}")))?;
    tokenizer
        .with_truncation(Some(TruncationParams {
            max_length: MAX_RERANK_TOKENS,
            ..Default::default()
        }))
        .map_err(|err| RerankError::Load(format!("tokenizer truncation: {err}")))?;
    let yes_id = answer_token_id(&tokenizer, "yes")
        .ok_or_else(|| RerankError::MissingAnswerTokens(model.to_string()))?;
    let no_id = answer_token_id(&tokenizer, "no")
        .ok_or_else(|| RerankError::MissingAnswerTokens(model.to_string()))?;
    if yes_id == no_id {
        return Err(RerankError::MissingAnswerTokens(model.to_string()));
    }
    let session = build_session(&dir.join(weights_file), device).map_err(RerankError::Load)?;
    let has_attention_mask = has_input(&session, "attention_mask");
    let has_position_ids = has_input(&session, "position_ids");
    let past_inputs = empty_past_inputs(&session);
    let output_name = if has_output(&session, "logits") {
        "logits".to_string()
    } else {
        session
            .outputs()
            .first()
            .map(|output| output.name().to_string())
            .ok_or_else(|| RerankError::Load("model has no outputs".to_string()))?
    };
    Ok(Box::new(OnnxRerankEncoder {
        session: Mutex::new(session),
        tokenizer,
        has_attention_mask,
        has_position_ids,
        past_inputs,
        output_name,
        yes_id,
        no_id,
    }))
}

/// The answer tokens are looked up by exact token first and by encoding the bare word as a
/// fallback, matching how the model card extracts them from the vocabulary.
fn answer_token_id(tokenizer: &Tokenizer, word: &str) -> Option<u32> {
    tokenizer.token_to_id(word).or_else(|| {
        tokenizer
            .encode(word, false)
            .ok()
            .and_then(|encoding| encoding.get_ids().last().copied())
    })
}

struct OnnxRerankEncoder {
    session: Mutex<Session>,
    tokenizer: Tokenizer,
    has_attention_mask: bool,
    has_position_ids: bool,
    past_inputs: Vec<(String, Vec<i64>)>,
    output_name: String,
    yes_id: u32,
    no_id: u32,
}

impl RerankEncoder for OnnxRerankEncoder {
    fn encode_prompt(&self, prompt: &str) -> Result<TokenizedInput, RerankError> {
        let encoding = self
            .tokenizer
            .encode(prompt, true)
            .map_err(|err| RerankError::Tokenize(err.to_string()))?;
        let seq = encoding.get_ids().len();
        if seq == 0 {
            return Err(RerankError::Tokenize(
                "prompt produced no tokens".to_string(),
            ));
        }
        let input_ids: Vec<i64> = encoding.get_ids().iter().map(|&id| i64::from(id)).collect();
        let attention_mask: Vec<i64> = encoding
            .get_attention_mask()
            .iter()
            .map(|&value| i64::from(value))
            .collect();
        Ok(TokenizedInput {
            input_ids,
            attention_mask,
            dims: [1, seq],
        })
    }

    fn logits(&self, input: &TokenizedInput) -> Result<RerankLogits, RerankError> {
        let [batch, seq] = input.dims;
        if batch != 1
            || seq == 0
            || input.input_ids.len() != seq
            || input.attention_mask.len() != seq
        {
            return Err(RerankError::Inference(format!(
                "unexpected reranker input shape {:?}",
                input.dims
            )));
        }
        let mut run_inputs = ort::inputs![
            "input_ids" => Tensor::from_array(([batch, seq], input.input_ids.clone()))
                .map_err(|err| RerankError::Inference(err.to_string()))?
        ];
        if self.has_attention_mask {
            run_inputs.push((
                "attention_mask".into(),
                Tensor::from_array(([batch, seq], input.attention_mask.clone()))
                    .map_err(|err| RerankError::Inference(err.to_string()))?
                    .into(),
            ));
        }
        if self.has_position_ids {
            let position_ids: Vec<i64> = (0..seq as i64).collect();
            run_inputs.push((
                "position_ids".into(),
                Tensor::from_array(([batch, seq], position_ids))
                    .map_err(|err| RerankError::Inference(err.to_string()))?
                    .into(),
            ));
        }
        for (name, shape) in &self.past_inputs {
            let dims = resolve_past_shape(shape, batch);
            run_inputs.push((
                name.clone().into(),
                Tensor::from_array((dims, Vec::<f32>::new()))
                    .map_err(|err| RerankError::Inference(err.to_string()))?
                    .into(),
            ));
        }
        let mut session = self.session.lock().unwrap_or_else(|err| err.into_inner());
        let outputs = session
            .run(run_inputs)
            .map_err(|err| RerankError::Inference(err.to_string()))?;
        let (dims, data) =
            output_f32(&outputs, &self.output_name).map_err(RerankError::Inference)?;
        if dims.len() != 3 || dims[0] != batch || dims[1] != seq {
            return Err(RerankError::Inference(format!(
                "expected logits [{batch}, {seq}, vocab], got {dims:?}"
            )));
        }
        Ok(RerankLogits {
            data: data.to_vec(),
            dims,
        })
    }

    fn yes_id(&self) -> u32 {
        self.yes_id
    }

    fn no_id(&self) -> u32 {
        self.no_id
    }
}
