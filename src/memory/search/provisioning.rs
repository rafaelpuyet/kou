// Background provisioning for the local semantic search models: state, progress, errors,
// retries and cache checks. Tests inject the loaders so nothing touches the network.
use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;

use crate::memory::MemoryError;

use super::embedder::DEFAULT_EMBEDDING_MODEL;
use super::provisioning_worker::{Shared, Started};
use super::reranker::DEFAULT_RERANKER_MODEL;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelKind {
    Embedder,
    Reranker,
}

impl ModelKind {
    pub(super) fn key(self) -> &'static str {
        match self {
            ModelKind::Embedder => "embedder",
            ModelKind::Reranker => "reranker",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalModelState {
    Idle,
    Downloading,
    Ready,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LocalModelStatus {
    pub state: LocalModelState,
    pub progress: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued: Option<bool>,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl LocalModelStatus {
    fn idle(model: String) -> Self {
        LocalModelStatus {
            state: LocalModelState::Idle,
            progress: None,
            queued: None,
            model,
            error: None,
        }
    }

    pub(super) fn ready(model: String) -> Self {
        LocalModelStatus {
            state: LocalModelState::Ready,
            progress: Some(1.0),
            queued: None,
            model,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryModelsStatus {
    pub embedder: LocalModelStatus,
    pub reranker: LocalModelStatus,
}

pub type ProgressCallback<'a> = &'a (dyn Fn(f64) + Send + Sync);
pub type WarmFn =
    Arc<dyn for<'a> Fn(&str, ProgressCallback<'a>) -> Result<(), MemoryError> + Send + Sync>;
pub type CachedFn = Arc<dyn Fn(ModelKind, &str) -> bool + Send + Sync>;

#[derive(Clone, Default)]
pub struct MemoryProvisionerDeps {
    pub warm_embedder: Option<WarmFn>,
    pub warm_reranker: Option<WarmFn>,
    pub is_cached: Option<CachedFn>,
}

impl MemoryProvisionerDeps {
    pub fn with_warm_embedder<F>(mut self, loader: F) -> Self
    where
        F: for<'a> Fn(&str, ProgressCallback<'a>) -> Result<(), MemoryError>
            + Send
            + Sync
            + 'static,
    {
        self.warm_embedder = Some(Arc::new(loader));
        self
    }

    pub fn with_warm_reranker<F>(mut self, loader: F) -> Self
    where
        F: for<'a> Fn(&str, ProgressCallback<'a>) -> Result<(), MemoryError>
            + Send
            + Sync
            + 'static,
    {
        self.warm_reranker = Some(Arc::new(loader));
        self
    }

    pub fn with_is_cached<F>(mut self, is_cached: F) -> Self
    where
        F: Fn(ModelKind, &str) -> bool + Send + Sync + 'static,
    {
        self.is_cached = Some(Arc::new(is_cached));
        self
    }
}

#[derive(Debug, Clone, Default)]
pub struct MemoryPrepareOptions {
    pub embedder_model: Option<String>,
    pub reranker_model: Option<String>,
    pub reranker: Option<bool>,
}

#[derive(Debug, Clone, Copy)]
pub struct EnsureOptions {
    pub select: bool,
    pub ordered: bool,
}

impl Default for EnsureOptions {
    fn default() -> Self {
        EnsureOptions {
            select: true,
            ordered: false,
        }
    }
}

pub fn resolve_local_embedder_model(model: Option<&str>) -> String {
    model
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_EMBEDDING_MODEL)
        .to_owned()
}

pub fn resolve_local_reranker_model(model: Option<&str>) -> String {
    model
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_RERANKER_MODEL)
        .to_owned()
}

fn resolve(kind: ModelKind, model: Option<&str>) -> String {
    match kind {
        ModelKind::Embedder => resolve_local_embedder_model(model),
        ModelKind::Reranker => resolve_local_reranker_model(model),
    }
}

#[derive(Clone)]
pub struct MemoryProvisioner {
    shared: Arc<Shared>,
}

impl MemoryProvisioner {
    pub fn new(data_dir: impl Into<PathBuf>, deps: MemoryProvisionerDeps) -> Self {
        MemoryProvisioner {
            shared: Arc::new(Shared::new(data_dir.into(), deps)),
        }
    }

    pub fn with_defaults(data_dir: impl Into<PathBuf>) -> Self {
        Self::new(data_dir, MemoryProvisionerDeps::default())
    }

    fn ensure_blocking(&self, kind: ModelKind, model: Option<&str>, opts: EnsureOptions) {
        let (key, resolved, started) = self.shared.begin(kind, model, opts.select, opts.ordered);
        match started {
            Started::Done => {}
            Started::Existing(handle) => handle.wait(),
            Started::New(handle) => {
                self.shared
                    .execute(kind, key, resolved, Arc::clone(&handle));
            }
        }
    }

    fn spawn(&self, kind: ModelKind, model: Option<&str>, opts: EnsureOptions) {
        let (key, resolved, started) = self.shared.begin(kind, model, opts.select, opts.ordered);
        if let Started::New(handle) = started {
            let shared = Arc::clone(&self.shared);
            std::thread::spawn(move || shared.execute(kind, key, resolved, handle));
        }
    }

    pub fn ensure_embedder(&self) {
        self.ensure_blocking(ModelKind::Embedder, None, EnsureOptions::default());
    }

    pub fn ensure_embedder_model(&self, model: &str, opts: EnsureOptions) {
        self.ensure_blocking(ModelKind::Embedder, Some(model), opts);
    }

    pub fn ensure_reranker(&self) {
        self.ensure_blocking(ModelKind::Reranker, None, EnsureOptions::default());
    }

    pub fn ensure_reranker_model(&self, model: &str, opts: EnsureOptions) {
        self.ensure_blocking(ModelKind::Reranker, Some(model), opts);
    }

    /// Startup provisioning: cached models are ready, missing ones download in the background.
    pub fn start(&self, embedder_model: Option<&str>, reranker_model: Option<&str>) {
        for (kind, model) in [
            (ModelKind::Embedder, embedder_model),
            (ModelKind::Reranker, reranker_model),
        ] {
            let Some(model) = model.filter(|value| !value.trim().is_empty()) else {
                continue;
            };
            let resolved = resolve(kind, Some(model));
            let key = format!("{}:{}", kind.key(), resolved);
            self.shared.set_current(kind, resolved.clone());
            if self.shared.status_ready_or_inflight(&key) {
                continue;
            }
            if self.shared.cached_on_disk(kind, &resolved) {
                self.shared.mark_ready(key, resolved);
                continue;
            }
            self.spawn(
                kind,
                Some(&resolved),
                EnsureOptions {
                    select: false,
                    ordered: true,
                },
            );
        }
    }

    pub fn status_for_embedder(&self, model: Option<&str>) -> LocalModelStatus {
        let requested = match model {
            Some(value) => resolve_local_embedder_model(Some(value)),
            None => self.shared.current_embedder(),
        };
        let key = format!("embedder:{requested}");
        self.shared
            .status(&key)
            .unwrap_or_else(|| LocalModelStatus::idle(requested))
    }

    pub fn status_for_reranker(&self, model: Option<&str>) -> LocalModelStatus {
        let requested = match model {
            Some(value) => resolve_local_reranker_model(Some(value)),
            None => self.shared.current_reranker(),
        };
        let key = format!("reranker:{requested}");
        self.shared
            .status(&key)
            .unwrap_or_else(|| LocalModelStatus::idle(requested))
    }

    pub fn snapshot(&self) -> MemoryModelsStatus {
        MemoryModelsStatus {
            embedder: self.status_for_embedder(None),
            reranker: self.status_for_reranker(None),
        }
    }

    /// Triggers the requested local downloads (non-blocking) and returns the current status.
    pub fn prepare(&self, opts: MemoryPrepareOptions) -> MemoryModelsStatus {
        let embedder_model = opts
            .embedder_model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let reranker_model = opts
            .reranker_model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let ordered = EnsureOptions {
            select: true,
            ordered: true,
        };
        if let Some(model) = embedder_model {
            self.spawn(ModelKind::Embedder, Some(model), ordered);
        }
        if let Some(model) = reranker_model {
            self.spawn(ModelKind::Reranker, Some(model), ordered);
        }
        if opts.reranker == Some(true) {
            self.spawn(ModelKind::Reranker, reranker_model, ordered);
        }
        if embedder_model.is_none() && reranker_model.is_none() && opts.reranker.is_none() {
            self.spawn(ModelKind::Embedder, None, ordered);
            self.spawn(ModelKind::Reranker, None, ordered);
        }
        self.snapshot()
    }
}
