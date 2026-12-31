//! The live model catalog: configured providers, linked accounts, keyed endpoints and custom
//! models with their published metadata.
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use kou_protocol::{
    CatalogCurrent, CatalogModel, CatalogOrigin, CatalogProvider, ModelCatalogResponse,
};

use super::router::GatewayState;
use crate::app::models::custom::custom_models;
use crate::config::load_config;
use crate::config::model_profiles::{DEFAULT_MODEL_PROFILE_ID, DEFAULT_REASONING, model_ref_for};
use crate::connectors::{ModelContext, ProbeTransport};
use crate::llm::catalog::{CatalogEntry, ProviderCatalog, installed_providers, is_keyed_provider};
use crate::llm::credentials::{has_credential_source, resolve_credential};
use crate::llm::native::access::{client_settings, official_client_for_ref};
use crate::llm::native::official_clients;
use crate::llm::provider_main::{fetch_catalog, fetch_decision_models, official_client_catalog};
use crate::llm::providers::installation_catalog;

static KEYED_LABELS: OnceLock<Mutex<BTreeMap<String, String>>> = OnceLock::new();

fn labels() -> &'static Mutex<BTreeMap<String, String>> {
    KEYED_LABELS.get_or_init(|| Mutex::new(BTreeMap::new()))
}

pub(crate) fn set_keyed_label(provider: &str, label: Option<&str>) {
    let mut guard = labels()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match label.map(str::trim).filter(|label| !label.is_empty()) {
        Some(label) => {
            guard.insert(provider.to_owned(), label.to_owned());
        }
        None => {
            guard.remove(provider);
        }
    }
}

pub(crate) fn forget_keyed_label(provider: &str) {
    labels()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(provider);
}

fn keyed_label(provider: &str) -> Option<String> {
    let mapped = labels()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(provider)
        .cloned();
    mapped.or_else(|| {
        crate::llm::keyed_providers::keyed_provider(provider).and_then(|entry| entry.label)
    })
}

fn env_value(name: &str) -> String {
    std::env::var(name).unwrap_or_default().trim().to_owned()
}

fn environment_endpoint() -> Option<(String, String)> {
    let base_url = env_value("BASE_URL");
    let api_key = env_value("API_KEY");
    if base_url.is_empty() && api_key.is_empty() {
        return None;
    }
    let declared = env_value("PROVIDER");
    let name = if !declared.is_empty() {
        declared
    } else if base_url.is_empty() {
        "openai".to_owned()
    } else {
        "openai-compatible".to_owned()
    };
    Some((name, base_url))
}

pub(crate) fn entry_is_installed(state: &GatewayState, provider: &str) -> bool {
    let listed = match state.cwd.as_deref() {
        Some(cwd) => installed_providers(cwd).iter().any(|name| name == provider),
        None => is_keyed_provider(provider),
    };
    listed || environment_endpoint().is_some_and(|(name, _)| name == provider)
}

fn actual_catalog(state: &GatewayState) -> (ProviderCatalog, Option<String>) {
    let mut actual = match state.cwd.as_deref() {
        Some(cwd) => installation_catalog(cwd),
        None => crate::llm::builtin_catalog(),
    };
    let mut endpoint_name = None;
    if let Some((name, base_url)) = environment_endpoint()
        && !is_keyed_provider(&name)
        && !has_credential_source(&name)
    {
        let entry = actual.get(&name).cloned().unwrap_or_default();
        let merged_base = if base_url.is_empty() {
            entry.base_url.clone()
        } else {
            base_url
        };
        endpoint_name = Some(name.clone());
        if !merged_base.is_empty() {
            let api_key_env = if !env_value("API_KEY").is_empty() {
                "API_KEY".to_owned()
            } else {
                entry.api_key_env.clone()
            };
            let api = if entry.api.trim().is_empty() {
                "openai-completions".to_owned()
            } else {
                entry.api.clone()
            };
            actual.insert(
                name,
                CatalogEntry {
                    api,
                    base_url: merged_base,
                    api_key_env,
                    ..entry
                },
            );
        }
    }
    (actual, endpoint_name)
}

fn installed_names(
    state: &GatewayState,
    actual: &ProviderCatalog,
    endpoint_name: Option<&str>,
) -> Vec<String> {
    let mut names: Vec<String> = match state.cwd.as_deref() {
        Some(cwd) => installed_providers(cwd),
        None => crate::llm::keyed_providers::keyed_providers()
            .into_iter()
            .filter(|provider| !has_credential_source(&provider.provider))
            .map(|provider| provider.provider)
            .collect(),
    };
    names.retain(|name| actual.contains_key(name));
    if let Some(name) = endpoint_name
        && actual.contains_key(name)
        && !names.iter().any(|existing| existing == name)
    {
        names.push(name.to_owned());
    }
    names
}

async fn catalog_provider(
    transport: Arc<dyn ProbeTransport>,
    name: String,
    actual: ProviderCatalog,
    data_dir: Option<PathBuf>,
    label: Option<String>,
) -> CatalogProvider {
    let base_url = actual
        .get(&name)
        .map(|entry| entry.base_url.clone())
        .unwrap_or_default();
    let origin = if has_credential_source(&name) {
        CatalogOrigin::Account
    } else if is_keyed_provider(&name) {
        CatalogOrigin::Key
    } else {
        CatalogOrigin::Config
    };
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    let credential_ok = match resolve_credential(&name) {
        Ok(Some(credential)) if !credential.api_key.trim().is_empty() => {
            env.extend(credential.env);
            true
        }
        Ok(None) => !has_credential_source(&name),
        Ok(Some(_)) => false,
        Err(_) => !has_credential_source(&name),
    };
    let has_declared = actual
        .get(&name)
        .and_then(|entry| entry.models.as_ref())
        .is_some_and(|models| !models.is_empty());
    let (fetched, decisions) = if credential_ok || has_declared {
        let ctx = ModelContext {
            catalog: &actual,
            env: &env,
            redirect_error: has_credential_source(&name),
        };
        let fetched = fetch_catalog(transport.as_ref(), &name, &ctx).await;
        let decisions = fetch_decision_models(transport.as_ref(), &name, &ctx).await;
        (fetched, decisions)
    } else {
        (Vec::new(), Vec::new())
    };
    let custom_ids = data_dir
        .as_deref()
        .map(|dir| custom_models(dir, &name))
        .unwrap_or_default();
    let prefix = |id: &str| {
        if base_url.trim().is_empty() || id.starts_with(&format!("{name}/")) {
            id.to_owned()
        } else {
            format!("{name}/{id}")
        }
    };
    let mut models: Vec<CatalogModel> = fetched
        .into_iter()
        .map(|model| CatalogModel {
            id: prefix(&model.id),
            context: model.context,
            images: model.images,
            reasoning: model.reasoning,
            reasoning_levels: model.reasoning_levels,
            free: model.free,
            custom: None,
        })
        .collect();
    let known: HashSet<String> = models.iter().map(|model| model.id.clone()).collect();
    for id in custom_ids {
        let full = format!("{name}/{id}");
        if !known.contains(&full) {
            models.push(CatalogModel {
                id: full,
                context: None,
                images: None,
                reasoning: None,
                reasoning_levels: None,
                free: None,
                custom: Some(true),
            });
        }
    }
    CatalogProvider {
        name,
        base_url,
        models,
        decision_models: Some(decisions),
        origin: Some(origin),
        label,
    }
}

pub(crate) async fn catalog(state: &Arc<GatewayState>) -> ModelCatalogResponse {
    if let Some(data_dir) = state.data_dir.as_deref() {
        crate::llm::native::access::ensure_loaded(data_dir);
    }
    let config = state.cwd.as_ref().and_then(|cwd| load_config(cwd).ok());
    let profile = config
        .as_ref()
        .and_then(|config| config.model_profiles.get(DEFAULT_MODEL_PROFILE_ID));
    let current = CatalogCurrent {
        model: profile
            .map(|profile| model_ref_for(&profile.primary))
            .unwrap_or_default(),
        reasoning: profile
            .map(|profile| profile.primary.reasoning.clone())
            .unwrap_or_else(|| DEFAULT_REASONING.to_owned()),
    };
    let (actual, endpoint_name) = actual_catalog(state);
    let names = installed_names(state, &actual, endpoint_name.as_deref());
    let transport = super::connectors::probe_transport();
    let data_dir = state.data_dir.clone();
    let futures = names.into_iter().map(|name| {
        let transport = transport.clone();
        let actual = actual.clone();
        let data_dir = data_dir.clone();
        let label = if is_keyed_provider(&name) {
            keyed_label(&name)
        } else {
            None
        };
        async move { catalog_provider(transport, name, actual, data_dir, label).await }
    });
    let mut providers = futures_util::future::join_all(futures).await;
    let client_futures = official_clients().into_iter().filter_map(|client| {
        let id = client.id();
        if !client_settings(id).enabled || entry_is_installed(state, id.as_str()) {
            return None;
        }
        official_client_for_ref(&format!("{}/", id.as_str()), &actual)?;
        let data_dir = data_dir.clone();
        Some(async move {
            let fetched = official_client_catalog(&client).await.unwrap_or_default();
            let custom_ids = data_dir
                .as_deref()
                .map(|dir| custom_models(dir, id.as_str()))
                .unwrap_or_default();
            let mut models: Vec<CatalogModel> = fetched
                .into_iter()
                .map(|model| CatalogModel {
                    id: format!("{}/{}", id.as_str(), model.id),
                    context: model.context,
                    images: model.images,
                    reasoning: model.reasoning,
                    reasoning_levels: model.reasoning_levels,
                    free: model.free,
                    custom: None,
                })
                .collect();
            let known: HashSet<String> = models.iter().map(|model| model.id.clone()).collect();
            for custom in custom_ids {
                let full = format!("{}/{}", id.as_str(), custom);
                if !known.contains(&full) {
                    models.push(CatalogModel {
                        id: full,
                        context: None,
                        images: None,
                        reasoning: None,
                        reasoning_levels: None,
                        free: None,
                        custom: Some(true),
                    });
                }
            }
            CatalogProvider {
                name: id.as_str().to_owned(),
                base_url: String::new(),
                models,
                decision_models: Some(Vec::new()),
                origin: Some(CatalogOrigin::Account),
                label: Some(client.label().to_owned()),
            }
        })
    });
    providers.extend(futures_util::future::join_all(client_futures).await);
    ModelCatalogResponse {
        providers,
        levels: ["low", "medium", "high", "xhigh"]
            .into_iter()
            .map(str::to_owned)
            .collect(),
        current,
    }
}
