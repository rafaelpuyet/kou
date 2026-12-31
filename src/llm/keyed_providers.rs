//! Providers whose address and key the person typed on the server's computer. They live in
//! memory only: the computer that keeps the keys hands them over at startup and on every change.
use std::collections::BTreeMap;
use std::sync::{LazyLock, RwLock};

use serde::{Deserialize, Serialize};

use super::provider_kind::{ProviderKind, pick_kind};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyedProviderInput {
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub api: Option<String>,
    #[serde(rename = "baseURL")]
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyedProvider {
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub api: String,
    #[serde(rename = "baseURL")]
    pub base_url: String,
    pub api_key: String,
}

static KEYED: LazyLock<RwLock<BTreeMap<String, KeyedProvider>>> =
    LazyLock::new(|| RwLock::new(BTreeMap::new()));

/// Validates and keeps one provider; an error never repeats what was sent.
pub fn set_keyed_provider(input: KeyedProviderInput) -> Result<KeyedProvider, String> {
    let provider = input.provider.trim();
    if provider.is_empty() {
        return Err("the provider is not valid".to_owned());
    }
    let base_url = parse_provider_address(&input.base_url, true)
        .ok_or_else(|| "the address is not valid".to_owned())?;
    let api = input
        .api
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("openai-completions")
        .to_owned();
    let api_key = input.api_key.unwrap_or_default();
    if api_key.is_empty()
        && (api == "openai-responses" || pick_kind(provider, &base_url) == ProviderKind::Openai)
    {
        return Err("this provider needs a key".to_owned());
    }
    let label = input
        .label
        .as_deref()
        .map(str::trim)
        .filter(|label| !label.is_empty())
        .map(str::to_owned);
    let provider = KeyedProvider {
        provider: provider.to_owned(),
        label,
        api,
        base_url,
        api_key,
    };
    if let Ok(mut registry) = KEYED.write() {
        registry.insert(provider.provider.clone(), provider.clone());
    }
    Ok(provider)
}

/// Reads the startup list out of a raw JSON string; invalid items are skipped.
pub fn parse_keyed_providers(raw: &str) -> Vec<KeyedProvider> {
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    items
        .into_iter()
        .filter_map(|item| serde_json::from_value::<KeyedProviderInput>(item).ok())
        .filter_map(|input| set_keyed_provider(input).ok())
        .collect()
}

pub fn keyed_provider(provider: &str) -> Option<KeyedProvider> {
    KEYED.read().ok()?.get(provider).cloned()
}

pub fn keyed_providers() -> Vec<KeyedProvider> {
    KEYED
        .read()
        .map(|registry| registry.values().cloned().collect())
        .unwrap_or_default()
}

pub fn forget_keyed_provider(provider: &str) {
    if let Ok(mut registry) = KEYED.write() {
        registry.remove(provider);
    }
}

pub fn clear_keyed_providers() {
    if let Ok(mut registry) = KEYED.write() {
        registry.clear();
    }
}

/// A custom provider address, already normalized. HTTPS, or HTTP only for the local machine.
pub fn parse_provider_address(raw: &str, any_host: bool) -> Option<String> {
    if raw.trim().is_empty() {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let loopback = host == "localhost" || host == "127.0.0.1" || host == "[::1]" || host == "::1";
    if url.scheme() != "https" && !(url.scheme() == "http" && (any_host || loopback)) {
        return None;
    }
    Some(raw.trim().trim_end_matches('/').to_owned())
}
