pub mod file;
mod http;

pub use file::{download_file, download_file_with};
pub use http::HttpTransport;

use crate::cache::{
    CacheError, ModelSpec, cached_file_matches, model_cache_key, model_dir,
    purge_corrupt_model_cache,
};
use serde_json::Value;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use thiserror::Error;

pub const HF_BASE_URL: &str = "https://huggingface.co";

#[derive(Debug, Error)]
pub enum TransportError {
    #[error("{0}")]
    Message(String),
    #[error("transport io error: {0}")]
    Io(#[from] io::Error),
}

impl TransportError {
    pub fn new(message: impl Into<String>) -> Self {
        Self::Message(message.into())
    }
}

/// Network seam for model metadata and files. Tests supply an in-memory transport; the
/// bundled implementation talks to Hugging Face over HTTPS.
pub trait ModelTransport: Send + Sync {
    fn fetch(&self, url: &str) -> Result<Vec<u8>, TransportError>;

    /// Streams the body into `sink`. The default forwards `fetch` so simple transports only
    /// need to implement `fetch`; `HttpTransport` overrides it to avoid buffering weights.
    fn fetch_streaming(&self, url: &str, sink: &mut dyn Write) -> Result<u64, TransportError> {
        let bytes = self.fetch(url)?;
        sink.write_all(&bytes).map_err(TransportError::Io)?;
        Ok(bytes.len() as u64)
    }
}

#[derive(Debug, Error)]
pub enum DownloadError {
    #[error(transparent)]
    Transport(#[from] TransportError),
    #[error("invalid model metadata: {0}")]
    InvalidMetadata(String),
    #[error("model file not found in repository metadata: {0}")]
    MissingFile(String),
    #[error("model file metadata is incomplete: {0}")]
    MissingMetadata(String),
    #[error("size mismatch for {path}: expected {expected}, got {actual}")]
    SizeMismatch {
        path: String,
        expected: u64,
        actual: u64,
    },
    #[error("sha256 mismatch for {path}: expected {expected}, got {actual}")]
    HashMismatch {
        path: String,
        expected: String,
        actual: String,
    },
    #[error("download cancelled")]
    Cancelled,
    #[error(transparent)]
    Cache(#[from] CacheError),
    #[error("io error: {0}")]
    Io(#[from] io::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DownloadProgress {
    pub loaded: u64,
    pub total: Option<u64>,
}

/// Shared cancellation flag checked between chunks of a download.
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// One file of a model as resolved from repository metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedModelFile {
    /// Repository-relative path, for example `onnx/model_quantized.onnx`.
    pub path: String,
    pub url: String,
    pub size: Option<u64>,
    pub sha256: Option<String>,
}

/// Resolves Hugging Face file URLs and expected size/SHA-256 from the repository metadata API.
pub struct HuggingFaceResolver<'a> {
    transport: &'a dyn ModelTransport,
}

impl<'a> HuggingFaceResolver<'a> {
    pub fn new(transport: &'a dyn ModelTransport) -> Self {
        Self { transport }
    }

    pub fn metadata_url(repo: &str, revision: &str) -> String {
        format!("{HF_BASE_URL}/api/models/{repo}/revision/{revision}?blobs=true")
    }

    pub fn file_url(repo: &str, revision: &str, file: &str) -> String {
        format!("{HF_BASE_URL}/{repo}/resolve/{revision}/{file}")
    }

    pub fn resolve_model(&self, spec: &ModelSpec) -> Result<Vec<ResolvedModelFile>, DownloadError> {
        spec.validate()?;
        let metadata_url = Self::metadata_url(&spec.repo, &spec.revision);
        let body = self.transport.fetch(&metadata_url)?;
        let metadata: Value = serde_json::from_slice(&body)
            .map_err(|err| DownloadError::InvalidMetadata(err.to_string()))?;
        let siblings = metadata
            .get("siblings")
            .and_then(Value::as_array)
            .ok_or_else(|| DownloadError::InvalidMetadata("missing siblings list".to_string()))?;
        spec.files
            .iter()
            .map(|file| resolve_one(&spec.repo, &spec.revision, file, siblings))
            .collect()
    }
}

fn resolve_one(
    repo: &str,
    revision: &str,
    file: &str,
    siblings: &[Value],
) -> Result<ResolvedModelFile, DownloadError> {
    let entry = siblings
        .iter()
        .find(|entry| entry.get("rfilename").and_then(Value::as_str) == Some(file))
        .ok_or_else(|| DownloadError::MissingFile(file.to_string()))?;
    let lfs = entry.get("lfs").filter(|value| !value.is_null());
    let size = lfs
        .and_then(|lfs| lfs.get("size"))
        .and_then(Value::as_u64)
        .or_else(|| entry.get("size").and_then(Value::as_u64));
    let sha256 = lfs
        .and_then(|lfs| lfs.get("sha256"))
        .and_then(Value::as_str)
        .map(str::to_ascii_lowercase)
        .or_else(|| {
            entry
                .get("blobId")
                .and_then(Value::as_str)
                .filter(|blob| blob.len() == 64 && blob.bytes().all(|b| b.is_ascii_hexdigit()))
                .map(str::to_ascii_lowercase)
        });
    if file.to_ascii_lowercase().ends_with(".onnx") && (size.is_none() || sha256.is_none()) {
        return Err(DownloadError::MissingMetadata(file.to_string()));
    }
    Ok(ResolvedModelFile {
        path: file.to_string(),
        url: HuggingFaceResolver::file_url(repo, revision, file),
        size,
        sha256,
    })
}

pub fn part_path(dest: &Path) -> PathBuf {
    let mut name = dest.as_os_str().to_os_string();
    name.push(".part");
    PathBuf::from(name)
}

/// Ensures every file of `spec` is cached and verified. Existing valid files are kept;
/// a corrupt cache directory is purged first; missing files are downloaded and verified.
pub fn download_model(
    cache_root: &Path,
    spec: &ModelSpec,
    transport: &dyn ModelTransport,
) -> Result<PathBuf, DownloadError> {
    spec.validate()?;
    let key = model_cache_key(&spec.repo, &spec.revision)?;
    let dir = cache_root.join(key);
    purge_corrupt_model_cache(cache_root, &spec.repo, &spec.revision);
    let resolved = HuggingFaceResolver::new(transport).resolve_model(spec)?;
    let corrupt = resolved.iter().any(|file| {
        let dest = dir.join(&file.path);
        dest.exists() && !cached_file_matches(&dest, file.size, file.sha256.as_deref())
    });
    if corrupt && dir.exists() {
        fs::remove_dir_all(&dir)?;
    }
    fs::create_dir_all(&dir)?;
    for file in &resolved {
        let dest = dir.join(&file.path);
        if dest.exists() && cached_file_matches(&dest, file.size, file.sha256.as_deref()) {
            continue;
        }
        download_file(transport, file, &dest)?;
    }
    Ok(dir)
}

/// Returns the cache directory for a model, downloading only when the required files are
/// missing or structurally invalid, so an already cached model loads without touching the net.
pub fn ensure_model_cached(
    cache_root: &Path,
    repo: &str,
    weights_file: &str,
    transport: &dyn ModelTransport,
) -> Result<PathBuf, DownloadError> {
    let spec = ModelSpec::new(repo, weights_file);
    purge_corrupt_model_cache(cache_root, repo, &spec.revision);
    let dir = model_dir(cache_root, repo, &spec.revision)?;
    let complete = crate::cache::is_model_cached(cache_root, repo, &spec.revision)
        && spec.files.iter().all(|file| dir.join(file).is_file());
    if complete {
        return Ok(dir);
    }
    download_model(cache_root, &spec, transport)
}
