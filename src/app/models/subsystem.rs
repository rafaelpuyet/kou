//! Model profile resolution, persisted capability cache and provider creation for the app.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::config::Config;
use crate::config::ModelDecisionTarget;
use crate::config::model_profiles::{ModelProfile, ModelProfiles, model_ref_for};
use crate::llm::catalog::is_keyed_provider;
use crate::llm::providers::{ResolvedProvider, installation_catalog, resolve};

use super::accounts::restore_accounts_with;
use super::capabilities::{
    CapabilitySource, ModelCapabilities,
    forget_provider_capabilities as delete_provider_capabilities, load_context_windows,
    load_model_capabilities, save_model_capabilities,
};
use super::health::{ProfileHealth, is_provider_failure};

pub use crate::llm::provider_main::UNKNOWN_MODEL_CAPABILITIES;

/// Capabilities published for a model in the provider's metadata, when present.
pub fn model_capabilities(value: &Value) -> Option<ModelCapabilities> {
    let architecture = value.get("architecture")?;
    let modalities = architecture
        .get("input_modalities")
        .or_else(|| architecture.get("modalities").and_then(|m| m.get("input")))?;
    let list: Vec<&str> = modalities
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let capabilities = ModelCapabilities {
        vision: Some(list.contains(&"image") || list.contains(&"vision")),
        audio: Some(list.contains(&"audio")),
        video: Some(list.contains(&"video")),
        documents: Some(
            list.contains(&"document") || list.contains(&"file") || list.contains(&"pdf"),
        ),
    };
    Some(capabilities).filter(|caps| !caps.is_empty())
}

#[derive(Debug, Clone, Default)]
pub struct ResolveContext {
    pub session_id: Option<String>,
    pub profile: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedRunModel {
    pub profile: String,
    pub profile_name: String,
    pub model: String,
    pub fallback: String,
    pub reasoning: String,
    pub fallback_reasoning: String,
    pub context_window_override: u64,
    pub fallback_context_window_override: u64,
    pub model_error: Option<String>,
    pub capabilities: ModelCapabilities,
}

pub struct ModelsSubsystem {
    pub(super) config: Config,
    pub(super) data_dir: PathBuf,
    pub(super) cwd: PathBuf,
    pub(super) model_profiles: Arc<Mutex<ModelProfiles>>,
    pub(super) capability_cache: Arc<Mutex<BTreeMap<String, ModelCapabilities>>>,
    pub(super) context_windows: Arc<Mutex<BTreeMap<String, u64>>>,
    pub(super) capabilities: Arc<Mutex<ModelCapabilities>>,
    decision_model: Mutex<ModelDecisionTarget>,
    pub health: Arc<ProfileHealth>,
    pub(super) probe_transport: Option<Arc<dyn crate::connectors::ProbeTransport>>,
}

impl ModelsSubsystem {
    pub fn new(config: &Config, data_dir: &Path) -> Self {
        let cwd = std::env::current_dir().unwrap_or_default();
        Self::with_cwd(config, data_dir, &cwd)
    }

    pub fn with_cwd(config: &Config, data_dir: &Path, cwd: &Path) -> Self {
        crate::llm::native::access::load_client_settings(data_dir);
        let profiles = Arc::new(Mutex::new(config.model_profiles.clone()));
        let probe_profiles = profiles.clone();
        let probe_cwd = cwd.to_path_buf();
        let probe: super::health::ProbeFn = Arc::new(move |profile_id| {
            let profiles = probe_profiles.clone();
            let cwd = probe_cwd.clone();
            Box::pin(async move {
                let profiles = profiles
                    .lock()
                    .map(|guard| guard.clone())
                    .unwrap_or_default();
                let Some(profile) = profiles.get(&profile_id) else {
                    return false;
                };
                let catalog = installation_catalog(&cwd);
                let transport = crate::llm::stream::HttpTransport::shared();
                for target in [Some(&profile.primary), profile.fallback.as_ref()]
                    .into_iter()
                    .flatten()
                {
                    let model = model_ref_for(target);
                    if model.is_empty() {
                        continue;
                    }
                    let Ok(provider) =
                        resolve(&model, &catalog, |name| std::env::var(name).ok(), None)
                    else {
                        continue;
                    };
                    let messages = vec![crate::llm::messages::ChatMessage::user("hi")];
                    if crate::llm::loop_main::stream_once(
                        &transport, &provider, &messages, None, None, None,
                    )
                    .await
                    .is_ok()
                    {
                        return true;
                    }
                }
                false
            })
        });
        let health = Arc::new(ProfileHealth::new(data_dir, probe));
        ModelsSubsystem {
            config: config.clone(),
            data_dir: data_dir.to_path_buf(),
            cwd: cwd.to_path_buf(),
            model_profiles: profiles,
            capability_cache: Arc::new(Mutex::new(BTreeMap::new())),
            context_windows: Arc::new(Mutex::new(BTreeMap::new())),
            capabilities: Arc::new(Mutex::new(UNKNOWN_MODEL_CAPABILITIES)),
            decision_model: Mutex::new(config.decision_model.clone()),
            health,
            probe_transport: None,
        }
    }

    pub fn with_probe_transport(
        mut self,
        transport: Arc<dyn crate::connectors::ProbeTransport>,
    ) -> Self {
        self.probe_transport = Some(transport);
        self
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    pub fn config(&self) -> &Config {
        &self.config
    }

    pub fn model_profiles(&self) -> ModelProfiles {
        self.model_profiles
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    pub fn profile_names(&self) -> Vec<String> {
        self.model_profiles()
            .values()
            .map(|profile| profile.name.clone())
            .collect()
    }

    pub fn capabilities(&self) -> ModelCapabilities {
        self.capabilities
            .lock()
            .map(|guard| *guard)
            .unwrap_or(UNKNOWN_MODEL_CAPABILITIES)
    }

    pub fn capabilities_for(&self, reference: &str) -> ModelCapabilities {
        self.capability_cache
            .lock()
            .ok()
            .and_then(|cache| cache.get(reference.trim()).copied())
            .unwrap_or(UNKNOWN_MODEL_CAPABILITIES)
    }

    /// Loads the persisted capabilities and context windows without asking any provider.
    pub fn load_stored(&self) {
        match load_model_capabilities(&self.data_dir) {
            Ok(stored) => {
                if let Ok(mut cache) = self.capability_cache.lock() {
                    cache.clear();
                    cache.extend(stored);
                }
            }
            Err(error) => crate::log_warn!("[model] could not load stored capabilities: {error}"),
        }
        match load_context_windows(&self.data_dir) {
            Ok(windows) => {
                if let Ok(mut guard) = self.context_windows.lock() {
                    *guard = windows;
                }
            }
            Err(error) => {
                crate::log_warn!("[model] could not load stored context windows: {error}")
            }
        }
        self.apply_default_capabilities();
    }

    pub fn decision_model(&self) -> ModelDecisionTarget {
        self.decision_model
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or(ModelDecisionTarget {
                provider: String::new(),
                model: String::new(),
            })
    }

    pub fn replace_decision_model(&self, target: ModelDecisionTarget) {
        if let Ok(mut guard) = self.decision_model.lock() {
            *guard = target;
        }
    }

    pub fn answer_model(&self) -> Option<ResolvedProvider> {
        let profiles = crate::config::model_profiles::current_model_profiles(
            &self.cwd,
            &self.model_profiles(),
        );
        let profile = profiles.get(crate::config::model_profiles::DEFAULT_MODEL_PROFILE_ID)?;
        let reference = model_ref_for(&profile.primary);
        if reference.is_empty() || self.model_ref_error(&reference).is_some() {
            return None;
        }
        self.create_provider_for(&reference).ok()
    }

    pub fn learn_capabilities(&self, reference: &str, patch: &ModelCapabilities) {
        let key = reference.trim();
        if key.is_empty() {
            return;
        }
        let current = self
            .capability_cache
            .lock()
            .ok()
            .and_then(|cache| cache.get(key).copied())
            .unwrap_or(UNKNOWN_MODEL_CAPABILITIES);
        let mut next = current;
        let mut changed = false;
        for field in ModelCapabilities::FIELDS {
            if let Some(value) = patch.get(field)
                && current.get(field) != Some(value)
            {
                next.set(field, Some(value));
                changed = true;
            }
        }
        if !changed {
            return;
        }
        if let Ok(mut cache) = self.capability_cache.lock() {
            cache.insert(key.to_owned(), next);
        }
        if let Err(error) =
            save_model_capabilities(&self.data_dir, key, patch, CapabilitySource::Learned)
        {
            crate::log_warn!("[model] could not persist learned capabilities for {key}: {error}");
        }
        self.apply_default_capabilities();
    }

    pub fn forget_provider_capabilities(&self, provider: &str) {
        let name = provider.trim();
        if name.is_empty() {
            return;
        }
        let prefix = format!("{name}/");
        if let Err(error) = delete_provider_capabilities(&self.data_dir, name) {
            crate::log_warn!("[model] could not forget capabilities for {name}: {error}");
        }
        if let Ok(mut cache) = self.capability_cache.lock() {
            cache.retain(|reference, _| !reference.starts_with(&prefix));
        }
        if let Ok(mut windows) = self.context_windows.lock() {
            windows.retain(|reference, _| !reference.starts_with(&prefix));
        }
        self.apply_default_capabilities();
    }

    pub async fn initialize(&self) {
        self.load_stored();
        self.refresh_capabilities().await;
    }

    /// Replaces the profile table without touching metadata or health.
    pub fn set_model_profiles(&self, next: ModelProfiles) {
        if let Ok(mut guard) = self.model_profiles.lock() {
            *guard = next;
        }
    }

    /// Replaces the live profile table, reconfiguring health for retargeted profiles.
    pub async fn replace_model_profiles(&self, next: ModelProfiles) {
        let identifiers = |profile: &ModelProfile| {
            [Some(&profile.primary), profile.fallback.as_ref()]
                .into_iter()
                .flatten()
                .map(model_ref_for)
                .collect::<Vec<_>>()
        };
        let current = self.model_profiles();
        let retargeted: Vec<String> = current
            .iter()
            .filter(|(id, profile)| {
                next.get(*id)
                    .is_some_and(|updated| identifiers(updated) != identifiers(profile))
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in current.keys() {
            if !next.contains_key(id) {
                self.health.forget(id);
            }
        }
        if let Ok(mut guard) = self.model_profiles.lock() {
            *guard = next;
        }
        for id in retargeted {
            self.health.reconfigured(&id);
        }
        self.refresh_capabilities().await;
    }

    pub fn is_keyed_provider(&self, provider: &str) -> bool {
        is_keyed_provider(provider)
    }

    pub fn restore_accounts(&self) {
        let env: BTreeMap<String, String> = std::env::vars().collect();
        let home = crate::connectors::user_home(|name| std::env::var(name).ok());
        restore_accounts_with(&self.data_dir, &self.cwd, &env, &home);
    }

    pub fn is_provider_failure(error: &str) -> bool {
        is_provider_failure(error)
    }
}
