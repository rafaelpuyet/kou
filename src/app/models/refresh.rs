//! Catalog metadata refresh for profile model targets, persisted per provider/model.
use super::capabilities::{CapabilitySource, ModelCapabilities, save_model_capabilities};
use super::subsystem::{ModelsSubsystem, UNKNOWN_MODEL_CAPABILITIES};
use crate::config::model_profiles::model_ref_for;
use crate::llm::providers::installation_catalog;

impl ModelsSubsystem {
    pub(super) fn apply_default_capabilities(&self) {
        let chosen = self.resolve_model();
        let capabilities = if chosen.model_error.is_some() {
            UNKNOWN_MODEL_CAPABILITIES
        } else {
            chosen.capabilities
        };
        if let Ok(mut guard) = self.capabilities.lock() {
            *guard = capabilities;
        }
    }

    fn capability_refs(&self) -> Vec<String> {
        let mut references = Vec::new();
        for profile in self.model_profiles().values() {
            for target in [Some(&profile.primary), profile.fallback.as_ref()]
                .into_iter()
                .flatten()
            {
                let reference = model_ref_for(target);
                if !reference.is_empty()
                    && self.model_ref_error(&reference).is_none()
                    && !references.contains(&reference)
                {
                    references.push(reference);
                }
            }
        }
        references
    }

    /// Resolves metadata for profile targets not yet known and persists what they publish.
    pub async fn refresh_capabilities(&self) {
        let pending: Vec<String> = self
            .capability_refs()
            .into_iter()
            .filter(|reference| {
                let cached = self
                    .capability_cache
                    .lock()
                    .map(|cache| cache.contains_key(reference))
                    .unwrap_or(false);
                let window = self
                    .context_windows
                    .lock()
                    .map(|windows| windows.contains_key(reference))
                    .unwrap_or(false);
                !cached || !window
            })
            .collect();
        for reference in pending {
            if self.refresh_official_reference(&reference).await {
                continue;
            }
            let Some(transport) = self.probe_transport.clone() else {
                continue;
            };
            let catalog = installation_catalog(&self.cwd);
            let options = self.provider_options_for(&reference);
            let env: std::collections::BTreeMap<String, String> = std::env::vars().collect();
            let Some(published) = crate::llm::provider_main::resolve_model_metadata(
                transport.as_ref(),
                &options,
                &catalog,
                &env,
            )
            .await
            else {
                continue;
            };
            let current = self
                .capability_cache
                .lock()
                .ok()
                .and_then(|cache| cache.get(&reference).copied())
                .unwrap_or(UNKNOWN_MODEL_CAPABILITIES);
            let published_caps = crate::llm::provider_main::model_capabilities(Some(&published));
            let mut patch = ModelCapabilities::default();
            if let Some(caps) = published_caps {
                for field in ModelCapabilities::FIELDS {
                    if current.get(field).is_none()
                        && let Some(value) = caps.get(field)
                    {
                        patch.set(field, Some(value));
                    }
                }
            }
            let context = published.context.unwrap_or(0);
            if let Ok(mut windows) = self.context_windows.lock() {
                windows.insert(reference.clone(), context);
            }
            if !patch.is_empty() {
                let mut next = current;
                next.merge(&patch);
                if let Ok(mut cache) = self.capability_cache.lock() {
                    cache.insert(reference.clone(), next);
                }
            }
            let _ = crate::app::models::capabilities::save_context_window(
                &self.data_dir,
                &reference,
                context,
            );
            let _ = save_model_capabilities(
                &self.data_dir,
                &reference,
                &patch,
                CapabilitySource::Catalog,
            );
        }
        self.apply_default_capabilities();
    }
}
