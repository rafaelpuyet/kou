use kou::config::{EmbeddingProvider, Embeddings};
use kou::memory::{
    Embedder, EmbedderKind, MemoryLimits, MemoryOptions, MemoryStore, OnnxEmbedder, SearchQuery,
    build_embedder, search_memory, search_paths_for, select_embedder,
};
use tempfile::tempdir;

fn config(provider: EmbeddingProvider) -> Embeddings {
    Embeddings {
        base_url: String::new(),
        model: String::new(),
        api_key: String::new(),
        provider,
    }
}

#[test]
fn selector_falls_back_to_hashing_and_search_works() {
    let dir = tempdir().unwrap();
    let opts = MemoryOptions::default();
    let store = MemoryStore::new(dir.path(), &opts, MemoryLimits::default()).unwrap();
    store
        .write("viaje.md", "# Bariloche\n\nel viaje de octubre", None)
        .unwrap();
    let paths = search_paths_for(dir.path(), &opts);
    for provider in [
        EmbeddingProvider::Local,
        EmbeddingProvider::Auto,
        EmbeddingProvider::Http,
    ] {
        let choice = select_embedder(&config(provider), dir.path());
        assert_eq!(choice.kind(), EmbedderKind::Hashing, "{provider:?}");
    }
    let embedder = build_embedder(&config(EmbeddingProvider::Auto), dir.path());
    let hits = search_memory(
        &paths,
        Some(embedder.as_ref()),
        &SearchQuery::semantic("octubre"),
    )
    .unwrap();
    assert_eq!(hits[0].path, "viaje.md");
    assert!(hits[0].via.iter().any(|via| via == "semantic"));
}

#[test]
fn onnx_identity_keeps_the_vectors_an_installation_already_has() {
    let dir = tempdir().unwrap();
    let embedder = OnnxEmbedder::new(dir.path(), None);
    let identity = embedder.identity();
    assert_eq!(identity, "local:onnx-community/Qwen3-Embedding-0.6B-ONNX");
    assert_eq!(embedder.dim(), 1024);
    assert_eq!(embedder.cache_dir(), dir.path().join("models"));
    let custom = OnnxEmbedder::new(dir.path(), Some("example/custom"));
    assert!(custom.identity().contains("example/custom"));
    assert_ne!(custom.identity(), identity);
}

#[cfg(not(feature = "onnx"))]
#[test]
fn onnx_embedder_reports_runtime_disabled() {
    let dir = tempdir().unwrap();
    let embedder = OnnxEmbedder::new(dir.path(), None);
    let error = embedder
        .embed(&["hola".to_owned()])
        .unwrap_err()
        .to_string();
    assert!(error.contains("local model runtime disabled"), "{error}");
}

#[cfg(feature = "onnx")]
#[test]
fn onnx_embedder_uses_data_dir_cache_and_fails_without_files() {
    let dir = tempdir().unwrap();
    let embedder = OnnxEmbedder::new(dir.path(), None);
    assert_eq!(embedder.cache_dir(), dir.path().join("models"));
    assert!(!embedder.is_cached());
    let error = embedder
        .embed(&["hola".to_owned()])
        .unwrap_err()
        .to_string();
    assert!(error.contains("not downloaded"), "{error}");
    assert!(error.contains("Qwen3-Embedding-0.6B-ONNX"), "{error}");
    assert_eq!(std::fs::read_dir(embedder.cache_dir()).unwrap().count(), 0);
}

#[cfg(feature = "onnx")]
#[test]
fn selector_prefers_cached_local_onnx_model() {
    let dir = tempdir().unwrap();
    let model_dir = dir
        .path()
        .join("models/onnx-community/Qwen3-Embedding-0.6B-ONNX");
    std::fs::create_dir_all(model_dir.join("onnx")).unwrap();
    for file in ["config.json", "tokenizer.json", "tokenizer_config.json"] {
        std::fs::write(model_dir.join(file), "{}").unwrap();
    }
    std::fs::write(model_dir.join("onnx/model_quantized.onnx"), [0x08, 0x01]).unwrap();

    let local = select_embedder(&config(EmbeddingProvider::Local), dir.path());
    assert_eq!(local.kind(), EmbedderKind::Onnx);
    let auto = select_embedder(&config(EmbeddingProvider::Auto), dir.path());
    assert_eq!(auto.kind(), EmbedderKind::Onnx);

    let mut http = config(EmbeddingProvider::Http);
    http.base_url = "https://example.com".to_owned();
    http.model = "custom".to_owned();
    assert_eq!(
        select_embedder(&http, dir.path()).kind(),
        EmbedderKind::Hashing
    );
}
