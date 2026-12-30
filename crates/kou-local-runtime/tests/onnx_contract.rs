#![cfg(feature = "onnx")]

use kou_local_runtime::cache::{DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL};
use kou_local_runtime::device::OnnxDevice;
use kou_local_runtime::embedder::EmbedError;
use kou_local_runtime::embedder::onnx::load_onnx_embedder;
use kou_local_runtime::onnx::{
    build_session, environment, inspect_model, preferred_execution_providers, resolve_past_shape,
};
use kou_local_runtime::reranker::RerankError;
use kou_local_runtime::reranker::onnx::load_onnx_reranker;
use kou_local_runtime::vad::onnx::SileroVad;
use kou_local_runtime::vad::{SpeechModel, VAD_FRAME_SAMPLES};
use std::fs;
use std::path::Path;
use tempfile::TempDir;
use tokenizers::tokenizer::Tokenizer;
use tokenizers::{PaddingParams, PaddingStrategy, TruncationParams};

const MINIMAL_TOKENIZER: &str = r#"{
  "version": "1.0",
  "truncation": null,
  "padding": null,
  "added_tokens": [],
  "normalizer": null,
  "pre_tokenizer": {"type": "Whitespace"},
  "post_processor": null,
  "decoder": null,
  "model": {
    "type": "WordLevel",
    "vocab": {"[UNK]": 0, "[PAD]": 1, "yes": 2, "no": 3, "hello": 4, "world": 5},
    "unk_token": "[UNK]"
  }
}"#;

#[test]
fn ort_runtime_initializes_and_reports_missing_models() {
    assert!(
        environment().is_ok(),
        "ONNX Runtime loads in this environment"
    );
    let temp = TempDir::new().unwrap();
    let missing = temp.path().join("missing.onnx");
    assert!(build_session(&missing, OnnxDevice::Cpu).is_err());
    assert!(inspect_model(Path::new(&missing)).is_err());
}

#[test]
fn onnx_loaders_require_a_configured_cache_before_touching_the_network() {
    assert!(matches!(
        load_onnx_embedder(DEFAULT_EMBEDDING_MODEL, OnnxDevice::Cpu),
        Err(EmbedError::CacheNotConfigured)
    ));
    assert!(matches!(
        load_onnx_reranker(DEFAULT_RERANKER_MODEL, OnnxDevice::Cpu),
        Err(RerankError::CacheNotConfigured)
    ));
}

#[test]
fn the_bundled_voice_detector_loads_and_hears_no_speech_in_silence() {
    let mut detector = SileroVad::load().unwrap();
    for _ in 0..20 {
        let probability = detector
            .speech_probability(&[0.0; VAD_FRAME_SAMPLES])
            .unwrap();
        assert!(probability < 0.2, "silence scored {probability}");
    }
}

#[test]
fn execution_providers_follow_device_policy() {
    assert!(preferred_execution_providers(OnnxDevice::Cpu).is_empty());
    #[cfg(target_os = "windows")]
    assert_eq!(
        preferred_execution_providers(OnnxDevice::Auto).len(),
        2,
        "DirectML plus CPU fallback"
    );
    #[cfg(all(target_os = "linux", feature = "cuda"))]
    assert_eq!(preferred_execution_providers(OnnxDevice::Auto).len(), 2);
    #[cfg(all(target_os = "linux", not(feature = "cuda")))]
    assert!(preferred_execution_providers(OnnxDevice::Auto).is_empty());
}

#[test]
fn past_key_value_inputs_resolve_batch_and_zero_length_history() {
    assert_eq!(resolve_past_shape(&[-1, 8, -1, 128], 3), vec![3, 8, 0, 128]);
    assert_eq!(resolve_past_shape(&[1, 8, -1, 128], 2), vec![1, 8, 0, 128]);
    assert_eq!(resolve_past_shape(&[-1, 8, 0, 128], 4), vec![4, 8, 0, 128]);
}

#[test]
fn tokenizer_truncation_padding_and_answer_ids_work_offline() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("tokenizer.json");
    fs::write(&path, MINIMAL_TOKENIZER).unwrap();
    let mut tokenizer = Tokenizer::from_file(&path).unwrap();
    tokenizer
        .with_truncation(Some(TruncationParams {
            max_length: 512,
            ..Default::default()
        }))
        .unwrap();
    tokenizer.with_padding(Some(PaddingParams {
        strategy: PaddingStrategy::BatchLongest,
        pad_id: 1,
        pad_token: "[PAD]".to_string(),
        ..Default::default()
    }));
    assert_eq!(tokenizer.token_to_id("yes"), Some(2));
    assert_eq!(tokenizer.token_to_id("no"), Some(3));

    let long_prompt = "hello world ".repeat(600);
    let encodings = tokenizer
        .encode_batch(vec![long_prompt.as_str(), "yes"], true)
        .unwrap();
    assert_eq!(encodings.len(), 2);
    assert_eq!(
        encodings[0].get_ids().len(),
        512,
        "prompt is truncated to 512 tokens"
    );
    assert_eq!(encodings[0].get_attention_mask().len(), 512);
    assert_eq!(
        encodings[1].get_ids().len(),
        512,
        "short prompts are padded to the batch max"
    );
    assert_eq!(encodings[1].get_ids()[0], 2);
    assert_eq!(&encodings[1].get_ids()[1..4], &[1, 1, 1]);
    assert_eq!(encodings[1].get_attention_mask()[0], 1);
    assert_eq!(encodings[1].get_attention_mask()[1], 0);

    let single = tokenizer.encode("hello unknown", true).unwrap();
    assert_eq!(single.get_ids(), &[4, 0]);
    assert_eq!(single.get_attention_mask(), &[1, 1]);
}
