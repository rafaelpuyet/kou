//! Persisted metadata of official clients: context window and input capabilities they publish.
use crate::llm::catalog::split_model_id;
use crate::llm::provider_main::official_client_catalog;
use crate::llm::providers::installation_catalog;

use super::capabilities::{
    CapabilitySource, ModelCapabilities, save_context_window, save_model_capabilities,
};
use super::subsystem::{ModelsSubsystem, UNKNOWN_MODEL_CAPABILITIES};

impl ModelsSubsystem {
    /// Persists what an official client publishes about a model; false when the reference is not one.
    pub(super) async fn refresh_official_reference(&self, reference: &str) -> bool {
        let catalog = installation_catalog(&self.cwd);
        let options = self.provider_options_for(reference);
        let Some(client) =
            crate::llm::native::access::official_client_for_options(&options, &catalog)
        else {
            return false;
        };
        let Some(models) = official_client_catalog(&client).await else {
            return true;
        };
        let (_, id) = split_model_id(reference);
        let Some(model) = models.into_iter().find(|model| model.id == id) else {
            return true;
        };
        let current = self
            .capability_cache
            .lock()
            .ok()
            .and_then(|cache| cache.get(reference).copied())
            .unwrap_or(UNKNOWN_MODEL_CAPABILITIES);
        if model.images.is_some() {
            let mut patch = ModelCapabilities::default();
            for (field, value) in [
                ("vision", model.images == Some(true)),
                ("audio", false),
                ("video", false),
                ("documents", false),
            ] {
                if current.get(field).is_none() {
                    patch.set(field, Some(value));
                }
            }
            if !patch.is_empty() {
                let mut next = current;
                next.merge(&patch);
                if let Ok(mut cache) = self.capability_cache.lock() {
                    cache.insert(reference.to_owned(), next);
                }
                let _ = save_model_capabilities(
                    &self.data_dir,
                    reference,
                    &patch,
                    CapabilitySource::Catalog,
                );
            }
        }
        let context = model.context.unwrap_or(0);
        if let Ok(mut windows) = self.context_windows.lock() {
            windows.insert(reference.to_owned(), context);
        }
        let _ = save_context_window(&self.data_dir, reference, context);
        true
    }
}
