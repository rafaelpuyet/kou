//! The live model subsystem shared with the gateway: capability refreshes after provider changes.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use crate::app::models::ModelsSubsystem;

static MODELS: OnceLock<Mutex<HashMap<PathBuf, Arc<ModelsSubsystem>>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<PathBuf, Arc<ModelsSubsystem>>> {
    MODELS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key_for(data_dir: &Path) -> PathBuf {
    std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf())
}

pub fn install_models(data_dir: &Path, models: Arc<ModelsSubsystem>) {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key_for(data_dir), models);
}

pub fn models_for(data_dir: &Path) -> Option<Arc<ModelsSubsystem>> {
    registry()
        .lock()
        .ok()
        .and_then(|map| map.get(&key_for(data_dir)).cloned())
}

pub fn forget_and_refresh(data_dir: &Path, provider: &str) {
    let Some(models) = models_for(data_dir) else {
        return;
    };
    models.forget_provider_capabilities(provider);
    tokio::spawn(async move {
        models.refresh_capabilities().await;
    });
}
