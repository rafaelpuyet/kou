mod framing;
mod notice;

pub use framing::onnx_file_complete;
pub use notice::{ModelNotice, model_notice};

use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use thiserror::Error;

pub const DEFAULT_EMBEDDING_MODEL: &str = "onnx-community/Qwen3-Embedding-0.6B-ONNX";
pub const DEFAULT_RERANKER_MODEL: &str = "onnx-community/Qwen3-Reranker-0.6B-ONNX";
pub const DEFAULT_DTYPE: &str = "q8";
/// Published download size of the default embedder including its tokenizer files.
pub const DEFAULT_EMBEDDING_SIZE_MB: u32 = 596;
/// Published download size of the default reranker including its tokenizer files.
pub const DEFAULT_RERANKER_SIZE_MB: u32 = 1174;
pub const DEFAULT_REVISION: &str = "main";

/// Repository files a cached model needs, besides its weights.
pub const MODEL_TOKENIZER_FILES: [&str; 3] =
    ["config.json", "tokenizer.json", "tokenizer_config.json"];

#[derive(Debug, Error)]
pub enum CacheError {
    #[error("invalid model path: {0}")]
    InvalidPath(String),
    #[error("model cache is not configured")]
    NotConfigured,
    #[error("io error: {0}")]
    Io(#[from] io::Error),
}

static MODEL_CACHE_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Points the model cache at `<dataDir>/models` (created if missing). Kept separate from
/// boot so a read-only data directory only fails when a model is actually loaded.
pub fn configure_model_cache(data_dir: &Path) -> PathBuf {
    let root = models_root(data_dir);
    let _ = MODEL_CACHE_DIR.set(root.clone());
    let _ = fs::create_dir_all(&root);
    root
}

pub fn get_model_cache_dir() -> Option<&'static Path> {
    MODEL_CACHE_DIR.get().map(PathBuf::as_path)
}

pub fn models_root(data_dir: &Path) -> PathBuf {
    data_dir.join("models")
}

/// Whether a repository-relative path stays inside its cache directory.
pub fn is_safe_relative_path(path: &str) -> bool {
    if path.is_empty() || path.starts_with('/') || path.contains('\\') || path.contains('\0') {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    path.split('/')
        .all(|part| !part.is_empty() && part != "." && part != "..")
}

pub fn validate_revision(revision: &str) -> Result<(), CacheError> {
    let valid = !revision.is_empty()
        && revision.len() <= 128
        && revision != "."
        && revision != ".."
        && revision
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    if valid {
        Ok(())
    } else {
        Err(CacheError::InvalidPath(format!("revision {revision:?}")))
    }
}

/// Cache directory name for a repository. Revision `main` keeps the shared layout
/// `<dataDir>/models/<repo>/<file>`; any other revision uses `<repo>@<revision>/<file>`.
pub fn model_cache_key(repo: &str, revision: &str) -> Result<String, CacheError> {
    if !is_safe_relative_path(repo) {
        return Err(CacheError::InvalidPath(repo.to_string()));
    }
    validate_revision(revision)?;
    if revision == DEFAULT_REVISION {
        Ok(repo.to_string())
    } else {
        Ok(format!("{repo}@{revision}"))
    }
}

/// Directory holding every version of a repository. `cache_root` is `<dataDir>/models`.
pub fn model_dir(cache_root: &Path, repo: &str, revision: &str) -> Result<PathBuf, CacheError> {
    Ok(cache_root.join(model_cache_key(repo, revision)?))
}

/// Weights file selected by dtype. Only the pinned default `q8` is defined.
pub fn weights_file_for_dtype(dtype: &str) -> Option<&'static str> {
    match dtype {
        "q8" => Some("onnx/model_quantized.onnx"),
        _ => None,
    }
}

/// The default Qwen3 embedder keeps dtype q8; user-pinned models keep their own export.
pub fn embedding_weights_file(model: &str) -> Option<&'static str> {
    (model == DEFAULT_EMBEDDING_MODEL)
        .then(|| weights_file_for_dtype(DEFAULT_DTYPE))
        .flatten()
}

pub fn reranker_weights_file(model: &str) -> Option<&'static str> {
    (model == DEFAULT_RERANKER_MODEL)
        .then(|| weights_file_for_dtype(DEFAULT_DTYPE))
        .flatten()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelSpec {
    pub repo: String,
    pub revision: String,
    pub files: Vec<String>,
}

impl ModelSpec {
    pub fn new(repo: impl Into<String>, weights_file: &str) -> Self {
        let mut files: Vec<String> = MODEL_TOKENIZER_FILES
            .iter()
            .map(|file| (*file).to_string())
            .collect();
        files.push(weights_file.to_string());
        Self {
            repo: repo.into(),
            revision: DEFAULT_REVISION.to_string(),
            files,
        }
    }

    pub fn with_revision(mut self, revision: impl Into<String>) -> Self {
        self.revision = revision.into();
        self
    }

    pub fn validate(&self) -> Result<(), CacheError> {
        model_cache_key(&self.repo, &self.revision)?;
        if self.files.is_empty() {
            return Err(CacheError::InvalidPath(
                "model file list is empty".to_string(),
            ));
        }
        for file in &self.files {
            if !is_safe_relative_path(file) {
                return Err(CacheError::InvalidPath(file.clone()));
            }
        }
        Ok(())
    }
}

pub fn default_embedding_spec() -> ModelSpec {
    ModelSpec::new(
        DEFAULT_EMBEDDING_MODEL,
        weights_file_for_dtype(DEFAULT_DTYPE).expect("q8 weights are defined"),
    )
}

pub fn default_reranker_spec() -> ModelSpec {
    ModelSpec::new(
        DEFAULT_RERANKER_MODEL,
        weights_file_for_dtype(DEFAULT_DTYPE).expect("q8 weights are defined"),
    )
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex_encode(&Sha256::digest(bytes))
}

pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex_encode(&hasher.finalize()))
}

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Checks an existing file against its expected size and SHA-256 when known, plus its
/// structural validity (ONNX protobuf framing, JSON parse) when applicable.
pub fn cached_file_matches(path: &Path, size: Option<u64>, sha256: Option<&str>) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    if let Some(expected) = size
        && meta.len() != expected
    {
        return false;
    }
    if let Some(expected) = sha256
        && !sha256_file(path).is_ok_and(|actual| actual.eq_ignore_ascii_case(expected))
    {
        return false;
    }
    cached_file_valid(path)
}

fn cached_file_valid(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    if lower.ends_with(".onnx") {
        return onnx_file_complete(path);
    }
    if lower.ends_with(".json") {
        return fs::read(path)
            .ok()
            .is_some_and(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).is_ok());
    }
    if lower.ends_with(".part") {
        return false;
    }
    true
}

/// True when the model directory holds at least one complete ONNX weights file and every
/// cached ONNX or JSON file in it is structurally valid.
pub fn is_model_cached(cache_root: &Path, repo: &str, revision: &str) -> bool {
    let Ok(dir) = model_dir(cache_root, repo, revision) else {
        return false;
    };
    if !dir.is_dir() {
        return false;
    }
    let Ok(files) = files_under(&dir) else {
        return false;
    };
    let weights: Vec<&PathBuf> = files
        .iter()
        .filter(|path| {
            path.to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".onnx")
        })
        .collect();
    !weights.is_empty() && weights.iter().all(|path| onnx_file_complete(path))
}

/// Removes the whole model cache directory when any cached file is truncated, invalid JSON,
/// an interrupted `.part`, or unreadable. Returns true when something was purged.
pub fn purge_corrupt_model_cache(cache_root: &Path, repo: &str, revision: &str) -> bool {
    let Ok(dir) = model_dir(cache_root, repo, revision) else {
        return false;
    };
    if !dir.exists() {
        return false;
    }
    let files = match files_under(&dir) {
        Ok(files) => files,
        Err(_) => {
            let _ = fs::remove_dir_all(&dir);
            return true;
        }
    };
    if files.iter().all(|file| cached_file_valid(file)) {
        return false;
    }
    let _ = fs::remove_dir_all(&dir);
    true
}

fn files_under(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let mut out = Vec::new();
    collect_files(dir, &mut out)?;
    out.sort();
    Ok(out)
}

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            collect_files(&path, out)?;
        } else if file_type.is_file() {
            out.push(path);
        }
    }
    Ok(())
}
