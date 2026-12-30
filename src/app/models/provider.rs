//! Provider option resolution and canonical model references for the model subsystem.
use crate::app::config::NO_MODEL_CONFIGURED;
use crate::llm::catalog::{ProviderCatalog, is_keyed_provider};
use crate::llm::provider_kind::ProviderKind;
use crate::llm::provider_plan::{ProviderContext, ProviderOptions, resolve_provider_plan};
use crate::llm::providers::{ProviderError, ResolvedProvider, installation_catalog, resolve};

use super::subsystem::ModelsSubsystem;

impl ModelsSubsystem {
    pub(super) fn env(name: &str) -> Option<String> {
        std::env::var(name).ok()
    }

    pub(super) fn provider_options_for(&self, model_ref: &str) -> ProviderOptions {
        let trimmed = model_ref.trim();
        let (prefix, _) = crate::llm::catalog::split_model_id(trimmed);
        if let Some(prefix) = &prefix
            && is_keyed_provider(prefix)
        {
            return ProviderOptions {
                model: trimmed.to_owned(),
                ..ProviderOptions::default()
            };
        }
        let catalog = installation_catalog(&self.cwd);
        let env_provider = std::env::var("PROVIDER")
            .unwrap_or_default()
            .trim()
            .to_owned();
        let env_base = std::env::var("BASE_URL")
            .unwrap_or_default()
            .trim()
            .to_owned();
        let env_key = std::env::var("API_KEY")
            .unwrap_or_default()
            .trim()
            .to_owned();
        if prefix.as_deref() != Some(env_provider.as_str())
            && crate::llm::native::access::official_client_for_ref(trimmed, &catalog).is_some()
        {
            return ProviderOptions {
                model: trimmed.to_owned(),
                ..ProviderOptions::default()
            };
        }
        if let Some(prefix) = &prefix {
            let entry = catalog.get(prefix);
            if env_provider == *prefix && (!env_base.is_empty() || !env_key.is_empty()) {
                return ProviderOptions {
                    name: Some(prefix.clone()),
                    base_url: (!env_base.is_empty())
                        .then(|| env_base.clone())
                        .or_else(|| {
                            entry
                                .map(|item| item.base_url.trim().to_owned())
                                .filter(|v| !v.is_empty())
                        }),
                    api_key: (!env_key.is_empty()).then(|| env_key.clone()),
                    model: trimmed.to_owned(),
                };
            }
            if let Some(entry) = entry.filter(|entry| !entry.base_url.trim().is_empty()) {
                let entry_key = if entry.api_key_env.is_empty() {
                    String::new()
                } else {
                    std::env::var(&entry.api_key_env)
                        .unwrap_or_default()
                        .trim()
                        .to_owned()
                };
                let live_key = crate::llm::credentials::has_credential(prefix);
                let manual_key = !env_key.is_empty()
                    && env_provider.is_empty()
                    && (!env_base.is_empty() || prefix == "openai");
                if !entry_key.is_empty() || live_key || !manual_key {
                    return ProviderOptions {
                        model: trimmed.to_owned(),
                        ..ProviderOptions::default()
                    };
                }
            }
            if entry.is_none() && !env_provider.is_empty() && env_provider != "openai-compatible" {
                return ProviderOptions {
                    model: trimmed.to_owned(),
                    ..ProviderOptions::default()
                };
            }
            return ProviderOptions {
                name: Some(prefix.clone()),
                base_url: (!env_base.is_empty()).then(|| env_base.clone()),
                api_key: (!env_key.is_empty()).then(|| env_key.clone()),
                model: trimmed.to_owned(),
            };
        }
        ProviderOptions {
            name: (!env_provider.is_empty()).then(|| env_provider.clone()),
            base_url: (!env_base.is_empty()).then(|| env_base.clone()),
            api_key: (!env_key.is_empty()).then(|| env_key.clone()),
            model: trimmed.to_owned(),
        }
    }

    /// Builds the provider options for a canonical model reference.
    pub fn provider_options(&self, model_ref: &str) -> ProviderOptions {
        self.provider_options_for(model_ref)
    }

    pub fn create_provider_for(&self, model_ref: &str) -> Result<ResolvedProvider, ProviderError> {
        let options = self.provider_options_for(model_ref);
        let catalog: ProviderCatalog = installation_catalog(&self.cwd);
        let mut resolved = resolve(
            &options.model,
            &catalog,
            Self::env,
            options.api_key.as_deref(),
        )?;
        if resolved.dialect == crate::llm::providers::Dialect::OfficialClient {
            return Ok(resolved);
        }
        let ctx = ProviderContext::new(&|name: &str| Self::env(name));
        let plan = resolve_provider_plan(&options, &catalog, &ctx)?;
        resolved.base_url = plan.base_url;
        resolved.model_id = plan.model_id;
        Ok(resolved)
    }

    pub fn model_ref_error(&self, model_ref: &str) -> Option<String> {
        let reference = model_ref.trim();
        if reference.is_empty() {
            return Some(NO_MODEL_CONFIGURED.to_owned());
        }
        let catalog = installation_catalog(&self.cwd);
        let options = self.provider_options_for(reference);
        if let Some(client) =
            crate::llm::native::access::official_client_for_options(&options, &catalog)
        {
            return crate::llm::native::access::client_disabled(client.as_ref());
        }
        let ctx = ProviderContext::new(&|name: &str| Self::env(name));
        match resolve_provider_plan(&options, &catalog, &ctx) {
            Ok(plan) => {
                if plan.base_url.trim().is_empty() && plan.kind != ProviderKind::Openai {
                    Some(format!(
                        "No provider endpoint configured for model \"{reference}\""
                    ))
                } else {
                    None
                }
            }
            Err(error) => Some(error.to_string()),
        }
    }
}
