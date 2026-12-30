//! What the product knows about a provider before anyone configures it.
use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::credentials::{KEYED_API_KEY, ResolvedCredential, has_credential_source};
use super::keyed_providers::keyed_providers;

/// Asking a provider for its model list is a menu, not work: short patience, no retry.
pub const MODELS_TIMEOUT_MS: u64 = 4_000;

/// A header can take its value from the environment (`$NAME`): a session's account identifier
/// changes per person and cannot live fixed in the catalog.
pub fn with_env_headers(
    headers: Option<&BTreeMap<String, String>>,
    env: impl Fn(&str) -> Option<String>,
) -> Option<BTreeMap<String, String>> {
    let headers = headers?;
    let mut out = BTreeMap::new();
    for (name, value) in headers {
        if let Some(variable) = value.strip_prefix('$') {
            // A header without a value is not sent: sending it empty breaks the session worse.
            if let Some(value) = env(variable).filter(|value| !value.is_empty()) {
                out.insert(name.clone(), value);
            }
            continue;
        }
        out.insert(name.clone(), value.clone());
    }
    Some(out)
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    /// `openai-completions` or `openai-responses`.
    pub api: String,
    #[serde(rename = "baseURL")]
    pub base_url: String,
    pub api_key_env: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    /// Declared decision models for endpoints that do not publish them on `/models`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_models: Option<Vec<String>>,
    /// Extra parameters to request the catalog, when the provider requires them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models_query: Option<String>,
}

pub type ProviderCatalog = BTreeMap<String, CatalogEntry>;

pub fn builtin_catalog() -> ProviderCatalog {
    let mut catalog = ProviderCatalog::new();
    catalog.insert(
        "openai".to_owned(),
        CatalogEntry {
            api: "openai-completions".to_owned(),
            base_url: "https://api.openai.com/v1".to_owned(),
            api_key_env: "OPENAI_API_KEY".to_owned(),
            ..CatalogEntry::default()
        },
    );
    catalog.insert(
        "openai-compatible".to_owned(),
        CatalogEntry {
            api: "openai-completions".to_owned(),
            base_url: String::new(),
            api_key_env: "API_KEY".to_owned(),
            ..CatalogEntry::default()
        },
    );
    catalog
}

/// `provider/model` split at the first slash; a bare id keeps no prefix.
pub fn split_model_id(model: &str) -> (Option<String>, String) {
    let trimmed = model.trim();
    let Some((head, tail)) = trimmed.split_once('/') else {
        return (None, trimmed.to_owned());
    };
    let head = head.trim();
    let tail = tail.trim();
    if head.is_empty() {
        return (None, tail.to_owned());
    }
    (Some(head.to_owned()), tail.to_owned())
}

pub fn normalize_base_url(value: &str) -> String {
    value.trim().trim_end_matches('/').to_owned()
}

/// True when `url` stays inside `base_url`: the credential only signs its own endpoint.
pub fn url_within_base(url: &str, base_url: &str) -> bool {
    let (Ok(url), Ok(base)) = (url::Url::parse(url), url::Url::parse(base_url)) else {
        return false;
    };
    if url.origin() != base.origin() {
        return false;
    }
    let path = base.path().trim_end_matches('/');
    url.path() == path || url.path().starts_with(&format!("{path}/"))
}

pub fn builtin_provider_entry(id: &str) -> Option<CatalogEntry> {
    builtin_catalog().get(id).cloned()
}

fn active_keyed_providers() -> Vec<super::keyed_providers::KeyedProvider> {
    keyed_providers()
        .into_iter()
        .filter(|provider| !has_credential_source(&provider.provider))
        .collect()
}

pub fn is_keyed_provider(name: &str) -> bool {
    active_keyed_providers()
        .iter()
        .any(|provider| provider.provider == name)
}

pub fn keyed_provider_entry(name: &str) -> Option<CatalogEntry> {
    active_keyed_providers()
        .into_iter()
        .find(|provider| provider.provider == name)
        .map(|provider| CatalogEntry {
            api: provider.api.clone(),
            base_url: provider.base_url.clone(),
            api_key_env: if provider.api_key.is_empty() {
                String::new()
            } else {
                KEYED_API_KEY.to_owned()
            },
            ..CatalogEntry::default()
        })
}

/// Providers this installation has as data: written entries and hand-entered ones.
pub fn installed_providers(cwd: &Path) -> Vec<String> {
    let mut out = written_providers(cwd);
    for provider in active_keyed_providers() {
        if !out.contains(&provider.provider) {
            out.push(provider.provider);
        }
    }
    out
}

/// The full catalog used to resolve a model: built-ins, written entries and hand-entered ones.
pub fn load_providers_catalog(cwd: &Path) -> ProviderCatalog {
    let mut out = builtin_catalog();
    for (name, entry) in load_written_catalog(cwd) {
        out.insert(name, entry);
    }
    for provider in active_keyed_providers() {
        out.insert(
            provider.provider.clone(),
            CatalogEntry {
                api: provider.api.clone(),
                base_url: provider.base_url.clone(),
                api_key_env: if provider.api_key.is_empty() {
                    String::new()
                } else {
                    KEYED_API_KEY.to_owned()
                },
                ..CatalogEntry::default()
            },
        );
    }
    out
}

/// Canonical `provider/model` argument validation against a catalog.
pub fn resolve_model_id(arg: &str, catalog: &ProviderCatalog) -> Result<String, String> {
    let id = arg.trim();
    if id.is_empty() {
        return Err("model id cannot be empty (e.g. openai/gpt-4o-mini)".to_owned());
    }
    if let (Some(prefix), _) = split_model_id(id)
        && !catalog.contains_key(&prefix)
    {
        let known: Vec<&str> = {
            let mut names: Vec<&str> = catalog.keys().map(String::as_str).collect();
            names.sort_unstable();
            names
        };
        let list = if known.is_empty() {
            "none".to_owned()
        } else {
            known.join(", ")
        };
        return Err(format!(
            "unknown model \"{id}\": prefix \"{prefix}\" not in catalog (known: {list})"
        ));
    }
    Ok(id.to_owned())
}

/// Checked with the credential read for this request: the provider may have changed since it was
/// prepared.
pub fn may_sign(credential: &ResolvedCredential, url: &str, prepared_bound: bool) -> bool {
    !(prepared_bound || credential.endpoint_bound)
        || url_within_base(url, credential.base_url.as_deref().unwrap_or(""))
}

/// The providers this installation has as data: those written to `providers.json`.
pub fn written_providers(cwd: &Path) -> Vec<String> {
    let Ok(raw) = std::fs::read_to_string(cwd.join("providers.json")) else {
        return Vec::new();
    };
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    map.keys()
        .filter(|name| !name.trim().is_empty() && name.as_str() != "$comment")
        .cloned()
        .collect()
}

/// Rows published on `/models`, shared by the chat and decision model lists.
pub async fn published_model_rows(
    transport: &dyn crate::connectors::ProbeTransport,
    name: &str,
    catalog: &ProviderCatalog,
    env: &BTreeMap<String, String>,
    redirect_error: bool,
) -> Option<(Vec<serde_json::Value>, String)> {
    let ctx = crate::connectors::ModelContext {
        catalog,
        env,
        redirect_error,
    };
    crate::connectors::models::published_model_rows(transport, name, &ctx).await
}

pub async fn fetch_catalog_models(
    transport: &dyn crate::connectors::ProbeTransport,
    name: &str,
    catalog: &ProviderCatalog,
    env: &BTreeMap<String, String>,
    redirect_error: bool,
) -> Vec<String> {
    let ctx = crate::connectors::ModelContext {
        catalog,
        env,
        redirect_error,
    };
    crate::connectors::fetch_catalog_models(transport, name, &ctx).await
}

pub async fn fetch_decision_models(
    transport: &dyn crate::connectors::ProbeTransport,
    name: &str,
    catalog: &ProviderCatalog,
    env: &BTreeMap<String, String>,
    redirect_error: bool,
) -> Vec<String> {
    let ctx = crate::connectors::ModelContext {
        catalog,
        env,
        redirect_error,
    };
    crate::connectors::fetch_decision_models(transport, name, &ctx).await
}

/// Reads `providers.json`: provider name to its entry, never a value.
pub fn load_written_catalog(cwd: &Path) -> ProviderCatalog {
    let Ok(raw) = std::fs::read_to_string(cwd.join("providers.json")) else {
        return ProviderCatalog::new();
    };
    let parsed = serde_json::from_str::<serde_json::Value>(&raw).ok();
    let Some(serde_json::Value::Object(map)) = parsed else {
        return ProviderCatalog::new();
    };
    map.into_iter()
        .filter_map(|(name, value)| {
            if name == "$comment" {
                return None;
            }
            let entry = serde_json::from_value::<CatalogEntry>(value).ok()?;
            Some((name, entry))
        })
        .collect()
}
