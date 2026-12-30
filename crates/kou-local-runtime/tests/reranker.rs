use kou_local_runtime::device::{DevicePolicy, OnnxDevice};
use kou_local_runtime::reranker::{
    LocalReranker, RerankEncoder, RerankError, RerankLogits, Reranker, TokenizedInput,
    rank_documents, rerank_prompt, yes_probability,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

fn cpu_policy() -> Arc<DevicePolicy> {
    Arc::new(DevicePolicy::with_probe(
        Some("cpu"),
        "windows",
        "x86_64",
        false,
    ))
}

fn auto_policy() -> Arc<DevicePolicy> {
    Arc::new(DevicePolicy::with_probe(None, "windows", "x86_64", false))
}

#[test]
fn reranker_prompt_matches_the_model_chat_format() {
    let prompt = rerank_prompt("which planet", "mars is red");
    let expected = "<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be \"yes\" or \"no\".<|im_end|>\n<|im_start|>user\n<Instruct>: Given a web search query, retrieve relevant passages that answer the query\n\n<Query>: which planet\n\n<Document>: mars is red<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n";
    assert_eq!(prompt, expected);
}

#[test]
fn yes_probability_reads_last_position_and_applies_sigmoid() {
    let logits = RerankLogits {
        data: vec![
            0.0, -100.0, 100.0, 0.0, 0.0, 5.0, 0.0, 0.0, // row 0, last token has yes=5, no=0
            0.0, 100.0, -100.0, 0.0, 0.0, 0.0, 5.0, 0.0, // row 1, last token has yes=0, no=5
        ],
        dims: vec![2, 2, 4],
    };
    let probabilities = yes_probability(&logits, 1, 2);
    assert_eq!(probabilities.len(), 2);
    assert!((probabilities[0] - 0.993_307_2).abs() < 1e-5);
    assert!((probabilities[1] - 0.006_692_851).abs() < 1e-5);
    assert_eq!(yes_probability(&logits, 1, 2,).len(), 2);
    let empty = RerankLogits {
        data: Vec::new(),
        dims: vec![0, 0, 0],
    };
    assert!(yes_probability(&empty, 1, 2).is_empty());
}

#[test]
fn rank_documents_sorts_descending_stably_and_applies_top_n() {
    let ranked = rank_documents(&[0.2, 0.9, 0.9, 0.1], None);
    let indices: Vec<usize> = ranked.iter().map(|result| result.index).collect();
    assert_eq!(indices, vec![1, 2, 0, 3]);
    assert_eq!(ranked[0].score, 0.9);
    let top_two = rank_documents(&[0.2, 0.9, 0.9, 0.1], Some(2));
    assert_eq!(top_two.len(), 2);
    assert_eq!(top_two[0].index, 1);
    assert_eq!(top_two[1].index, 2);
    assert!(rank_documents(&[0.2, 0.9], Some(0)).is_empty());
    assert_eq!(rank_documents(&[0.2, 0.9], Some(10)).len(), 2);
}

struct FakeEncoder {
    yes_id: u32,
    no_id: u32,
    calls: Arc<Mutex<Vec<String>>>,
    inputs: Arc<Mutex<Vec<TokenizedInput>>>,
    fail_next: Arc<AtomicBool>,
}

impl RerankEncoder for FakeEncoder {
    fn encode_prompt(&self, prompt: &str) -> Result<TokenizedInput, RerankError> {
        self.calls.lock().unwrap().push(prompt.to_string());
        let tokens: Vec<i64> = prompt.split_whitespace().map(|_| 1).collect();
        let seq = tokens.len();
        Ok(TokenizedInput {
            input_ids: tokens.clone(),
            attention_mask: vec![1; seq],
            dims: [1, seq],
        })
    }

    fn logits(&self, input: &TokenizedInput) -> Result<RerankLogits, RerankError> {
        if self.fail_next.swap(false, Ordering::SeqCst) {
            return Err(RerankError::Inference("synthetic failure".to_string()));
        }
        self.inputs.lock().unwrap().push(input.clone());
        let prompt = self
            .calls
            .lock()
            .unwrap()
            .last()
            .cloned()
            .unwrap_or_default();
        let document = prompt
            .split("<Document>: ")
            .nth(1)
            .and_then(|rest| rest.split("<|im_end|>").next())
            .unwrap_or("0");
        let score: f32 = document.parse().unwrap_or(0.0);
        let [batch, seq] = input.dims;
        let vocab = 4usize;
        let mut data = vec![0.0f32; batch * seq * vocab];
        let last = (seq - 1) * vocab;
        data[last + self.yes_id as usize] = score;
        data[last + self.no_id as usize] = 0.0;
        Ok(RerankLogits {
            data,
            dims: vec![batch, seq, vocab],
        })
    }

    fn yes_id(&self) -> u32 {
        self.yes_id
    }

    fn no_id(&self) -> u32 {
        self.no_id
    }
}

fn fake_encoder_loader(
    devices: Arc<Mutex<Vec<OnnxDevice>>>,
    calls: Arc<Mutex<Vec<String>>>,
    inputs: Arc<Mutex<Vec<TokenizedInput>>>,
    fail_next: Arc<AtomicBool>,
    yes_id: u32,
    no_id: u32,
) -> kou_local_runtime::reranker::RerankEncoderLoader {
    Arc::new(move |_model: &str, device: OnnxDevice| {
        devices.lock().unwrap().push(device);
        Ok::<Box<dyn RerankEncoder>, RerankError>(Box::new(FakeEncoder {
            yes_id,
            no_id,
            calls: Arc::clone(&calls),
            inputs: Arc::clone(&inputs),
            fail_next: Arc::clone(&fail_next),
        }))
    })
}

#[test]
fn local_reranker_scores_one_document_per_forward_and_orders_results() {
    let devices = Arc::new(Mutex::new(Vec::new()));
    let calls = Arc::new(Mutex::new(Vec::new()));
    let inputs = Arc::new(Mutex::new(Vec::new()));
    let fail_next = Arc::new(AtomicBool::new(false));
    let loader = fake_encoder_loader(
        Arc::clone(&devices),
        Arc::clone(&calls),
        Arc::clone(&inputs),
        Arc::clone(&fail_next),
        3,
        0,
    );
    let reranker = LocalReranker::with_loader("rerank-model", loader, cpu_policy());
    assert_eq!(reranker.name(), "local-rerank:rerank-model");
    assert!(!reranker.is_loaded());

    let query = "which planet";
    let documents: Vec<String> = ["0.2", "3.0", "1.0"]
        .iter()
        .map(|value| value.to_string())
        .collect();
    let results = reranker.rerank(query, &documents, None).unwrap();
    let order: Vec<usize> = results.iter().map(|result| result.index).collect();
    assert_eq!(order, vec![1, 2, 0]);
    let expected_high = 1.0 / (1.0 + (-3.0f32).exp());
    assert!((results[0].score - expected_high).abs() < 1e-5);
    assert!(reranker.is_loaded());
    assert_eq!(devices.lock().unwrap().len(), 1);
    let recorded_inputs = inputs.lock().unwrap();
    assert_eq!(recorded_inputs.len(), 3, "one forward pass per document");
    for (index, document) in documents.iter().enumerate() {
        let prompt = rerank_prompt(query, document);
        let seq = prompt.split_whitespace().count();
        assert_eq!(recorded_inputs[index].dims, [1, seq]);
        assert_eq!(recorded_inputs[index].input_ids.len(), seq);
        assert_eq!(recorded_inputs[index].attention_mask, vec![1; seq]);
    }
    let recorded: Vec<String> = calls.lock().unwrap().iter().take(3).cloned().collect();
    let expected_prompts: Vec<String> = documents
        .iter()
        .map(|document| rerank_prompt(query, document))
        .collect();
    assert_eq!(recorded, expected_prompts);
    drop(recorded_inputs);

    let top_one = reranker.rerank(query, &documents, Some(1)).unwrap();
    assert_eq!(top_one.len(), 1);
    assert_eq!(top_one[0].index, 1);
    assert_eq!(
        inputs.lock().unwrap().len(),
        6,
        "a second rerank runs one forward per document again"
    );
}

#[test]
fn local_reranker_uses_encoder_answer_ids_and_empty_documents_do_not_load() {
    let devices = Arc::new(Mutex::new(Vec::new()));
    let calls = Arc::new(Mutex::new(Vec::new()));
    let inputs = Arc::new(Mutex::new(Vec::new()));
    let fail_next = Arc::new(AtomicBool::new(false));
    let loader = fake_encoder_loader(
        Arc::clone(&devices),
        Arc::clone(&calls),
        Arc::clone(&inputs),
        Arc::clone(&fail_next),
        3,
        1,
    );
    let reranker = LocalReranker::with_loader("ids-model", loader, cpu_policy());
    assert!(reranker.rerank("q", &[], None).unwrap().is_empty());
    assert!(
        devices.lock().unwrap().is_empty(),
        "empty input never loads the model"
    );

    let documents = vec!["0.0".to_string()];
    let results = reranker.rerank("q", &documents, None).unwrap();
    assert!((results[0].score - 0.5).abs() < 1e-6);
    assert_eq!(results[0].index, 0);
}

#[test]
fn reranker_failure_evicts_and_falls_back_to_cpu() {
    let devices = Arc::new(Mutex::new(Vec::new()));
    let calls = Arc::new(Mutex::new(Vec::new()));
    let inputs = Arc::new(Mutex::new(Vec::new()));
    let fail_next = Arc::new(AtomicBool::new(true));
    let policy = auto_policy();
    let loader = fake_encoder_loader(
        Arc::clone(&devices),
        Arc::clone(&calls),
        Arc::clone(&inputs),
        Arc::clone(&fail_next),
        3,
        0,
    );
    let reranker = LocalReranker::with_loader("rerank-fallback", loader, Arc::clone(&policy));
    let documents = vec!["1.0".to_string()];
    let err = reranker.rerank("q", &documents, None).unwrap_err();
    assert!(matches!(err, RerankError::Inference(_)));
    assert!(policy.is_fallen_back("reranker:rerank-fallback"));
    assert!(!reranker.is_loaded());

    let results = reranker.rerank("q", &documents, None).unwrap();
    assert_eq!(results[0].index, 0);
    assert_eq!(
        *devices.lock().unwrap(),
        vec![OnnxDevice::Auto, OnnxDevice::Cpu]
    );
    assert!(reranker.is_loaded());
}

#[cfg(not(feature = "onnx"))]
#[test]
fn default_reranker_loader_reports_backend_unavailable_without_onnx_feature() {
    let reranker = LocalReranker::new();
    let err = reranker
        .rerank("query", &["document".to_string()], None)
        .unwrap_err();
    assert!(matches!(err, RerankError::BackendUnavailable));
}
