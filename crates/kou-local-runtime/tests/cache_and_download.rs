use kou_local_runtime::cache::{
    DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL, ModelSpec, cached_file_matches,
    default_embedding_spec, default_reranker_spec, embedding_weights_file, is_model_cached,
    is_safe_relative_path, model_cache_key, model_dir, models_root, onnx_file_complete,
    purge_corrupt_model_cache, sha256_hex, weights_file_for_dtype,
};
use kou_local_runtime::download::{
    DownloadError, HF_BASE_URL, HuggingFaceResolver, ModelTransport, TransportError, download_file,
    download_model, ensure_model_cached, part_path,
};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tempfile::TempDir;

fn valid_onnx_bytes() -> Vec<u8> {
    // field 1 varint, field 2 length-delimited, field 3 fixed32, field 4 fixed64
    let mut bytes = vec![
        0x08, 0x07, 0x12, 0x03, b'a', b'b', b'c', 0x1d, 1, 2, 3, 4, 0x21,
    ];
    bytes.extend(1..=8u8);
    bytes
}

fn write_model(cache_root: &Path, model: &str, weights: &[u8]) -> PathBuf {
    let dir = cache_root.join(model);
    fs::create_dir_all(dir.join("onnx")).unwrap();
    fs::write(dir.join("config.json"), b"{\"hidden_size\": 1024}").unwrap();
    fs::write(dir.join("tokenizer.json"), b"{}").unwrap();
    fs::write(dir.join("onnx").join("model_quantized.onnx"), weights).unwrap();
    dir
}

struct FakeTransport {
    responses: HashMap<String, Vec<u8>>,
    requested: Mutex<Vec<String>>,
}

impl FakeTransport {
    fn new(responses: Vec<(String, Vec<u8>)>) -> Self {
        Self {
            responses: responses.into_iter().collect(),
            requested: Mutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<String> {
        self.requested.lock().unwrap().clone()
    }
}

impl ModelTransport for FakeTransport {
    fn fetch(&self, url: &str) -> Result<Vec<u8>, TransportError> {
        self.requested.lock().unwrap().push(url.to_string());
        self.responses
            .get(url)
            .cloned()
            .ok_or_else(|| TransportError::new(format!("unexpected url {url}")))
    }
}

fn metadata_json(files: &[(&str, &[u8], Option<String>)]) -> Vec<u8> {
    let siblings: Vec<serde_json::Value> = files
        .iter()
        .map(|(name, bytes, sha256)| {
            let mut entry = serde_json::json!({
                "rfilename": name,
                "blobId": "0".repeat(40),
                "size": bytes.len(),
            });
            if let Some(sha256) = sha256 {
                entry["lfs"] = serde_json::json!({"sha256": sha256, "size": bytes.len()});
            }
            entry
        })
        .collect();
    serde_json::to_vec(&serde_json::json!({ "siblings": siblings })).unwrap()
}

struct Fixture {
    _temp: TempDir,
    cache_root: PathBuf,
    repo: &'static str,
    config: Vec<u8>,
    tokenizer: Vec<u8>,
    weights: Vec<u8>,
    transport: FakeTransport,
}

fn fixture() -> Fixture {
    let temp = TempDir::new().unwrap();
    let cache_root = models_root(temp.path());
    let repo = "example/model";
    let config = b"{\"max_position_embeddings\":32768}".to_vec();
    let tokenizer = b"{\"version\":\"1.0\"}".to_vec();
    let tokenizer_config = b"{\"model_max_length\":32768}".to_vec();
    let weights = valid_onnx_bytes();
    let metadata = metadata_json(&[
        ("config.json", &config, None),
        ("tokenizer.json", &tokenizer, Some(sha256_hex(&tokenizer))),
        ("tokenizer_config.json", &tokenizer_config, None),
        (
            "onnx/model_quantized.onnx",
            &weights,
            Some(sha256_hex(&weights)),
        ),
    ]);
    let metadata_url = HuggingFaceResolver::metadata_url(repo, "main");
    let responses = vec![
        (metadata_url, metadata.clone()),
        (
            HuggingFaceResolver::file_url(repo, "main", "config.json"),
            config.clone(),
        ),
        (
            HuggingFaceResolver::file_url(repo, "main", "tokenizer.json"),
            tokenizer.clone(),
        ),
        (
            HuggingFaceResolver::file_url(repo, "main", "tokenizer_config.json"),
            tokenizer_config,
        ),
        (
            HuggingFaceResolver::file_url(repo, "main", "onnx/model_quantized.onnx"),
            weights.clone(),
        ),
    ];
    Fixture {
        transport: FakeTransport::new(responses),
        _temp: temp,
        cache_root,
        repo,
        config,
        tokenizer,
        weights,
    }
}

fn spec(repo: &str, files: &[&str]) -> ModelSpec {
    ModelSpec {
        repo: repo.to_string(),
        revision: "main".to_string(),
        files: files.iter().map(|file| (*file).to_string()).collect(),
    }
}

#[test]
fn cache_layout_matches_repo_files_and_defaults() {
    let data_dir = Path::new("data");
    let root = models_root(data_dir);
    assert_eq!(
        root,
        data_dir.join("models"),
        "models live under <dataDir>/models"
    );
    assert_eq!(
        model_dir(&root, DEFAULT_EMBEDDING_MODEL, "main").unwrap(),
        root.join("onnx-community")
            .join("Qwen3-Embedding-0.6B-ONNX")
    );
    assert_eq!(
        model_cache_key(DEFAULT_RERANKER_MODEL, "main").unwrap(),
        DEFAULT_RERANKER_MODEL
    );
    assert_eq!(
        model_cache_key(DEFAULT_EMBEDDING_MODEL, "abc123").unwrap(),
        format!("{DEFAULT_EMBEDDING_MODEL}@abc123"),
        "pinned revisions get a distinct directory key"
    );
    assert_eq!(
        weights_file_for_dtype("q8"),
        Some("onnx/model_quantized.onnx")
    );
    assert_eq!(weights_file_for_dtype("fp32"), None);
    assert_eq!(
        embedding_weights_file(DEFAULT_EMBEDDING_MODEL),
        Some("onnx/model_quantized.onnx")
    );
    assert_eq!(embedding_weights_file("example/custom"), None);
    assert_eq!(
        default_embedding_spec().repo,
        "onnx-community/Qwen3-Embedding-0.6B-ONNX"
    );
    assert!(
        default_embedding_spec()
            .files
            .contains(&"onnx/model_quantized.onnx".to_string())
    );
    assert_eq!(
        default_reranker_spec().repo,
        "onnx-community/Qwen3-Reranker-0.6B-ONNX"
    );
    assert!(
        default_reranker_spec()
            .files
            .contains(&"onnx/model_quantized.onnx".to_string())
    );
    for bad in [
        "",
        "../escape",
        "a/../b",
        "/abs",
        "a\\b",
        "C:/drive",
        "a//b",
    ] {
        assert!(!is_safe_relative_path(bad), "{bad:?} must be rejected");
    }
    assert!(is_safe_relative_path(
        "onnx-community/model/onnx/model_quantized.onnx"
    ));
    assert!(spec("example/model", &["../escape"]).validate().is_err());
    assert!(
        spec("example/model", &["onnx/model_quantized.onnx"])
            .with_revision("../x")
            .validate()
            .is_err()
    );
}

#[test]
fn onnx_framing_detects_valid_and_truncated_models() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("model.onnx");
    let valid = valid_onnx_bytes();
    fs::write(&path, &valid).unwrap();
    assert!(onnx_file_complete(&path));
    fs::write(&path, &valid[..valid.len() - 1]).unwrap();
    assert!(!onnx_file_complete(&path), "truncated fixed64 payload");
    fs::write(&path, &valid[..5]).unwrap();
    assert!(
        !onnx_file_complete(&path),
        "declared payload longer than file"
    );
    fs::write(&path, []).unwrap();
    assert!(!onnx_file_complete(&path), "empty file");
    fs::write(
        &path,
        [
            0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01,
        ],
    )
    .unwrap();
    assert!(!onnx_file_complete(&path), "overlong varint");
    fs::write(&path, [0x0b, 0x00]).unwrap();
    assert!(!onnx_file_complete(&path), "unsupported wire type");
}

#[test]
fn cached_model_detection_and_corrupt_purge() {
    let temp = TempDir::new().unwrap();
    let root = models_root(temp.path());
    let repo = "example/model";
    let dir = write_model(&root, repo, &valid_onnx_bytes());
    assert!(is_model_cached(&root, repo, "main"));
    assert!(!purge_corrupt_model_cache(&root, repo, "main"));
    assert!(dir.exists());

    fs::write(dir.join("config.json"), b"{broken").unwrap();
    assert!(is_model_cached(&root, repo, "main"));
    assert!(purge_corrupt_model_cache(&root, repo, "main"));
    assert!(
        !dir.exists(),
        "broken JSON purges the whole model directory"
    );

    let dir = write_model(&root, repo, &valid_onnx_bytes());
    let weights = dir.join("onnx").join("model_quantized.onnx");
    let mut truncated = valid_onnx_bytes();
    truncated.truncate(truncated.len() - 2);
    fs::write(&weights, truncated).unwrap();
    assert!(!is_model_cached(&root, repo, "main"));
    assert!(purge_corrupt_model_cache(&root, repo, "main"));
    assert!(!dir.exists(), "truncated ONNX purges the cache");

    let dir = write_model(&root, repo, &valid_onnx_bytes());
    fs::write(dir.join("weights.onnx.part"), b"partial").unwrap();
    assert!(purge_corrupt_model_cache(&root, repo, "main"));
    assert!(!dir.exists(), "an interrupted .part purges the cache");
    assert!(!purge_corrupt_model_cache(&root, repo, "main"));
}

#[test]
fn downloads_verified_files_and_reuses_existing_cache() {
    let fx = fixture();
    let model_spec = ModelSpec::new(fx.repo, "onnx/model_quantized.onnx");
    let dir = download_model(&fx.cache_root, &model_spec, &fx.transport).unwrap();
    assert_eq!(dir, fx.cache_root.join(fx.repo));
    assert_eq!(fs::read(dir.join("config.json")).unwrap(), fx.config);
    assert_eq!(fs::read(dir.join("tokenizer.json")).unwrap(), fx.tokenizer);
    let weights_path = dir.join("onnx").join("model_quantized.onnx");
    assert_eq!(fs::read(&weights_path).unwrap(), fx.weights);
    assert!(!part_path(&weights_path).exists());
    assert_eq!(fx.transport.requests().len(), 5, "metadata plus four files");
    assert!(cached_file_matches(
        &weights_path,
        Some(fx.weights.len() as u64),
        Some(&sha256_hex(&fx.weights))
    ));

    let before = fx.transport.requests().len();
    let again = download_model(&fx.cache_root, &model_spec, &fx.transport).unwrap();
    assert_eq!(again, dir);
    let new_requests = &fx.transport.requests()[before..];
    assert_eq!(
        new_requests.len(),
        1,
        "only metadata is fetched when files are cached"
    );
    assert!(new_requests[0].contains("/api/models/"));

    let offline = FakeTransport::new(Vec::new());
    let cached = ensure_model_cached(
        &fx.cache_root,
        fx.repo,
        "onnx/model_quantized.onnx",
        &offline,
    )
    .unwrap();
    assert_eq!(cached, dir);
    assert!(
        offline.requests().is_empty(),
        "a valid cache never touches the network"
    );
}

#[test]
fn corrupt_cached_file_is_purged_and_redownloaded() {
    let fx = fixture();
    let model_spec = ModelSpec::new(fx.repo, "onnx/model_quantized.onnx");
    let dir = download_model(&fx.cache_root, &model_spec, &fx.transport).unwrap();
    let weights_path = dir.join("onnx").join("model_quantized.onnx");
    let mut corrupted = fx.weights.clone();
    corrupted[1] = 0x7f;
    fs::write(&weights_path, &corrupted).unwrap();
    assert!(!cached_file_matches(
        &weights_path,
        Some(fx.weights.len() as u64),
        Some(&sha256_hex(&fx.weights))
    ));

    let fresh = fixture();
    let fresh_spec = ModelSpec::new(fresh.repo, "onnx/model_quantized.onnx");
    let dir = download_model(&fx.cache_root, &fresh_spec, &fresh.transport).unwrap();
    assert_eq!(
        fs::read(dir.join("onnx").join("model_quantized.onnx")).unwrap(),
        fx.weights
    );
}

#[test]
fn download_rejects_bad_hash_and_size_and_leaves_no_partial_file() {
    let temp = TempDir::new().unwrap();
    let repo = "example/model";
    let data = b"weights".to_vec();
    let url = HuggingFaceResolver::file_url(repo, "main", "onnx/model_quantized.onnx");
    let transport = FakeTransport::new(vec![(url.clone(), data.clone())]);
    let dest = temp.path().join("onnx").join("model_quantized.onnx");

    let bad_hash = kou_local_runtime::download::ResolvedModelFile {
        path: "onnx/model_quantized.onnx".to_string(),
        url: url.clone(),
        size: Some(data.len() as u64),
        sha256: Some("0".repeat(64)),
    };
    let err = download_file(&transport, &bad_hash, &dest).unwrap_err();
    assert!(matches!(err, DownloadError::HashMismatch { .. }));
    assert!(!dest.exists());
    assert!(!part_path(&dest).exists());

    let bad_size = kou_local_runtime::download::ResolvedModelFile {
        path: "onnx/model_quantized.onnx".to_string(),
        url,
        size: Some(data.len() as u64 + 1),
        sha256: Some(sha256_hex(&data)),
    };
    let err = download_file(&transport, &bad_size, &dest).unwrap_err();
    assert!(matches!(err, DownloadError::SizeMismatch { .. }));
    assert!(!dest.exists());
    assert!(!part_path(&dest).exists());

    let ok = kou_local_runtime::download::ResolvedModelFile {
        path: "onnx/model_quantized.onnx".to_string(),
        url: HuggingFaceResolver::file_url(repo, "main", "onnx/model_quantized.onnx"),
        size: Some(data.len() as u64),
        sha256: Some(sha256_hex(&data)),
    };
    download_file(&transport, &ok, &dest).unwrap();
    assert_eq!(fs::read(&dest).unwrap(), data);
    assert!(!part_path(&dest).exists());
}

#[test]
fn metadata_resolution_requires_digests_for_weights() {
    let temp = TempDir::new().unwrap();
    let repo = "example/model";
    let weights = valid_onnx_bytes();
    let metadata_without_lfs = metadata_json(&[("onnx/model_quantized.onnx", &weights, None)]);
    let transport = FakeTransport::new(vec![(
        HuggingFaceResolver::metadata_url(repo, "main"),
        metadata_without_lfs,
    )]);
    let model_spec = spec(repo, &["onnx/model_quantized.onnx"]);
    let err = download_model(&temp.path().join("models"), &model_spec, &transport).unwrap_err();
    assert!(matches!(err, DownloadError::MissingMetadata(_)));

    let missing_file = metadata_json(&[]);
    let transport = FakeTransport::new(vec![(
        HuggingFaceResolver::metadata_url(repo, "main"),
        missing_file,
    )]);
    let err = download_model(&temp.path().join("models"), &model_spec, &transport).unwrap_err();
    assert!(matches!(err, DownloadError::MissingFile(_)));
}

#[test]
fn hugging_face_urls_use_repo_revision_and_file() {
    assert_eq!(
        HuggingFaceResolver::metadata_url("org/repo", "main"),
        format!("{HF_BASE_URL}/api/models/org/repo/revision/main?blobs=true")
    );
    assert_eq!(
        HuggingFaceResolver::file_url("org/repo", "main", "onnx/model_quantized.onnx"),
        format!("{HF_BASE_URL}/org/repo/resolve/main/onnx/model_quantized.onnx")
    );
    assert_eq!(
        HuggingFaceResolver::file_url("org/repo", "abc123", "config.json"),
        format!("{HF_BASE_URL}/org/repo/resolve/abc123/config.json")
    );
}
