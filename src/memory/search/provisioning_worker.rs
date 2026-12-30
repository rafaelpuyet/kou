use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use crate::memory::MemoryError;

use super::embedder::DEFAULT_EMBEDDING_MODEL;
use super::provisioning::{
    LocalModelState, LocalModelStatus, MemoryProvisionerDeps, ModelKind, ProgressCallback,
    resolve_local_embedder_model, resolve_local_reranker_model,
};
use super::reranker::DEFAULT_RERANKER_MODEL;

fn resolve(kind: ModelKind, model: Option<&str>) -> String {
    match kind {
        ModelKind::Embedder => resolve_local_embedder_model(model),
        ModelKind::Reranker => resolve_local_reranker_model(model),
    }
}

fn file_name_ok(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('/')
        && !name.contains(':')
        && !name.chars().any(|c| c.is_control())
        && name
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn weights_for(kind: ModelKind, model: &str) -> &'static str {
    let default = match kind {
        ModelKind::Embedder => model == DEFAULT_EMBEDDING_MODEL,
        ModelKind::Reranker => model == DEFAULT_RERANKER_MODEL,
    };
    if default {
        "onnx/model_quantized.onnx"
    } else {
        "onnx/model.onnx"
    }
}

fn default_is_cached(data_dir: &Path, kind: ModelKind, model: &str) -> bool {
    if !file_name_ok(model) {
        return false;
    }
    let root = data_dir.join("models");
    let dir = root.join(model);
    let required = [
        "config.json",
        "tokenizer.json",
        "tokenizer_config.json",
        weights_for(kind, model),
    ];
    if !required.iter().all(|file| dir.join(file).is_file()) {
        return false;
    }
    #[cfg(feature = "onnx")]
    {
        kou_local_runtime::cache::is_model_cached(
            &root,
            model,
            kou_local_runtime::cache::DEFAULT_REVISION,
        )
    }
    #[cfg(not(feature = "onnx"))]
    {
        true
    }
}

#[cfg(feature = "onnx")]
pub(super) fn default_download(
    data_dir: &Path,
    kind: ModelKind,
    model: &str,
    on_progress: ProgressCallback<'_>,
) -> Result<(), MemoryError> {
    use kou_local_runtime::cache::{
        ModelSpec, embedding_weights_file, models_root, reranker_weights_file,
    };
    use kou_local_runtime::download::{HttpTransport, download_model};

    let weights = match kind {
        ModelKind::Embedder => embedding_weights_file(model),
        ModelKind::Reranker => reranker_weights_file(model),
    }
    .unwrap_or("onnx/model.onnx");
    let spec = ModelSpec::new(model, weights);
    let transport = HttpTransport::new();
    download_model(&models_root(data_dir), &spec, &transport)
        .map_err(|error| MemoryError::Other(error.to_string()))?;
    on_progress(1.0);
    Ok(())
}

#[cfg(not(feature = "onnx"))]
pub(super) fn default_download(
    _data_dir: &Path,
    _kind: ModelKind,
    _model: &str,
    _on_progress: ProgressCallback<'_>,
) -> Result<(), MemoryError> {
    Err(MemoryError::Other(
        "local model runtime disabled; build with the `onnx` feature".to_owned(),
    ))
}

#[derive(Default)]
pub(super) struct Inflight {
    done: Mutex<bool>,
    cvar: Condvar,
}

impl Inflight {
    pub(super) fn wait(&self) {
        let mut done = self.done.lock().unwrap_or_else(|error| error.into_inner());
        while !*done {
            done = self
                .cvar
                .wait(done)
                .unwrap_or_else(|error| error.into_inner());
        }
    }

    fn finish(&self) {
        let mut done = self.done.lock().unwrap_or_else(|error| error.into_inner());
        *done = true;
        self.cvar.notify_all();
    }
}

struct State {
    statuses: HashMap<String, LocalModelStatus>,
    inflight: HashMap<String, Arc<Inflight>>,
    current_embedder: String,
    current_reranker: String,
}

pub(super) enum Started {
    Done,
    Existing(Arc<Inflight>),
    New(Arc<Inflight>),
}

pub(super) struct Shared {
    data_dir: PathBuf,
    deps: MemoryProvisionerDeps,
    state: Mutex<State>,
}

impl Shared {
    pub(super) fn new(data_dir: PathBuf, deps: MemoryProvisionerDeps) -> Self {
        Shared {
            data_dir,
            deps,
            state: Mutex::new(State {
                statuses: HashMap::new(),
                inflight: HashMap::new(),
                current_embedder: DEFAULT_EMBEDDING_MODEL.to_owned(),
                current_reranker: DEFAULT_RERANKER_MODEL.to_owned(),
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(super) fn current_embedder(&self) -> String {
        self.lock().current_embedder.clone()
    }

    pub(super) fn current_reranker(&self) -> String {
        self.lock().current_reranker.clone()
    }

    pub(super) fn cached_on_disk(&self, kind: ModelKind, model: &str) -> bool {
        match &self.deps.is_cached {
            Some(is_cached) => is_cached(kind, model),
            None => default_is_cached(&self.data_dir, kind, model),
        }
    }

    fn run_load(
        &self,
        kind: ModelKind,
        model: &str,
        on_progress: ProgressCallback<'_>,
    ) -> Result<(), MemoryError> {
        let injected = match kind {
            ModelKind::Embedder => self.deps.warm_embedder.as_ref(),
            ModelKind::Reranker => self.deps.warm_reranker.as_ref(),
        };
        if let Some(loader) = injected {
            return loader(model, on_progress);
        }
        default_download(&self.data_dir, kind, model, on_progress)
    }

    pub(super) fn begin(
        &self,
        kind: ModelKind,
        model: Option<&str>,
        select: bool,
        ordered: bool,
    ) -> (String, String, Started) {
        let resolved = resolve(kind, model);
        let key = format!("{}:{}", kind.key(), resolved);
        let mut state = self.lock();
        if select {
            match kind {
                ModelKind::Embedder => state.current_embedder = resolved.clone(),
                ModelKind::Reranker => state.current_reranker = resolved.clone(),
            }
        }
        if let Some(handle) = state.inflight.get(&key).cloned() {
            return (key, resolved, Started::Existing(handle));
        }
        if state
            .statuses
            .get(&key)
            .is_some_and(|status| status.state == LocalModelState::Ready)
        {
            return (key, resolved, Started::Done);
        }
        let handle = Arc::new(Inflight::default());
        state.inflight.insert(key.clone(), handle.clone());
        state.statuses.insert(
            key.clone(),
            LocalModelStatus {
                state: LocalModelState::Downloading,
                progress: Some(0.0),
                queued: ordered.then_some(true),
                model: resolved.clone(),
                error: None,
            },
        );
        (key, resolved, Started::New(handle))
    }

    pub(super) fn execute(
        self: &Arc<Self>,
        kind: ModelKind,
        key: String,
        model: String,
        handle: Arc<Inflight>,
    ) {
        {
            let mut state = self.lock();
            if let Some(status) = state.statuses.get_mut(&key)
                && status.state == LocalModelState::Downloading
            {
                status.queued = None;
            }
        }
        let shared = Arc::clone(self);
        let progress_key = key.clone();
        let on_progress = move |progress: f64| {
            let mut state = shared.lock();
            if let Some(status) = state.statuses.get_mut(&progress_key)
                && status.state == LocalModelState::Downloading
            {
                let clamped = if progress.is_finite() {
                    progress.clamp(0.0, 1.0)
                } else {
                    0.0
                };
                status.progress = Some(clamped);
            }
        };
        let result = self.run_load(kind, &model, &on_progress);
        {
            let mut state = self.lock();
            match result {
                Ok(()) => {
                    state
                        .statuses
                        .insert(key.clone(), LocalModelStatus::ready(model));
                }
                Err(error) => {
                    let message: String = error.to_string().chars().take(300).collect();
                    state.statuses.insert(
                        key.clone(),
                        LocalModelStatus {
                            state: LocalModelState::Error,
                            progress: None,
                            queued: None,
                            model,
                            error: Some(message),
                        },
                    );
                }
            }
            state.inflight.remove(&key);
        }
        handle.finish();
    }

    pub(super) fn mark_ready(&self, key: String, model: String) {
        let mut state = self.lock();
        state.statuses.insert(key, LocalModelStatus::ready(model));
    }

    pub(super) fn set_current(&self, kind: ModelKind, model: String) {
        let mut state = self.lock();
        match kind {
            ModelKind::Embedder => state.current_embedder = model,
            ModelKind::Reranker => state.current_reranker = model,
        }
    }

    pub(super) fn status_ready_or_inflight(&self, key: &str) -> bool {
        let state = self.lock();
        state.inflight.contains_key(key)
            || state
                .statuses
                .get(key)
                .is_some_and(|status| status.state == LocalModelState::Ready)
    }

    pub(super) fn status(&self, key: &str) -> Option<LocalModelStatus> {
        self.lock().statuses.get(key).cloned()
    }
}
