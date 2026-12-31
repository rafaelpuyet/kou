//! Credentials read from their sources at use time. Synchronized ones keep only the source
//! reference and are read again on every use; manually entered keys stay for the run.
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{LazyLock, RwLock};

use super::keyed_providers::{clear_keyed_providers, keyed_provider};
use crate::connectors::types::{
    ConnectorCredential, CredentialSource, PersistedSource, ProviderSourceRef,
};

/// Variable a hand-entered provider's key travels under, only inside its own requests.
pub const KEYED_API_KEY: &str = "KOU_KEYED_API_KEY";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCredential {
    pub provider: String,
    pub api_key: String,
    pub api_key_env: Option<String>,
    pub base_url: Option<String>,
    pub env: BTreeMap<String, String>,
    /// It only signs requests to its own base URL: a synchronized source or a hand-entered one.
    pub endpoint_bound: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FixedCredential {
    api_key: String,
    api_key_env: Option<String>,
    base_url: Option<String>,
    env: BTreeMap<String, String>,
}

static FIXED: LazyLock<RwLock<BTreeMap<String, FixedCredential>>> =
    LazyLock::new(|| RwLock::new(BTreeMap::new()));
static SOURCES: LazyLock<RwLock<BTreeMap<String, CredentialSource>>> =
    LazyLock::new(|| RwLock::new(BTreeMap::new()));

fn fixed_credential(provider: &str) -> Option<FixedCredential> {
    if let Some(keyed) = keyed_provider(provider) {
        if keyed.api_key.is_empty() {
            return None;
        }
        return Some(FixedCredential {
            api_key: keyed.api_key.clone(),
            api_key_env: Some(KEYED_API_KEY.to_owned()),
            base_url: Some(keyed.base_url),
            env: BTreeMap::from([(KEYED_API_KEY.to_owned(), keyed.api_key)]),
        });
    }
    FIXED.read().ok()?.get(provider).cloned()
}

/// Stores a provider credential for this run. A synchronized credential keeps only its source.
pub fn register_credential(credential: &ConnectorCredential) {
    if let Some(source) = &credential.source {
        register_source_credential(&credential.provider, source);
        return;
    }
    let mut env = credential.env.clone().unwrap_or_default();
    if !credential.api_key_env.is_empty() {
        env.insert(credential.api_key_env.clone(), credential.api_key.clone());
    }
    let fixed = FixedCredential {
        api_key: credential.api_key.clone(),
        api_key_env: (!credential.api_key_env.is_empty()).then_some(credential.api_key_env.clone()),
        base_url: (!credential.base_url.is_empty()).then_some(credential.base_url.clone()),
        env,
    };
    if let Ok(mut registry) = FIXED.write() {
        registry.insert(credential.provider.clone(), fixed);
    }
}

pub fn register_source_credential(provider: &str, source: &CredentialSource) {
    if let Ok(mut registry) = SOURCES.write() {
        registry.insert(provider.to_owned(), source.clone());
    }
}

pub fn register_source_ref(provider: &str, source: &ProviderSourceRef) {
    register_source_credential(
        provider,
        &CredentialSource {
            connector: source.connector.clone(),
            source: source.source.clone(),
            home: None,
        },
    );
}

/// Registers the non-secret source references persisted in the installation files.
pub fn register_persisted_credentials(cwd: &Path, data_dir: &Path) {
    let home = crate::connectors::user_home(|name| std::env::var(name).ok());
    let home = (!home.is_empty()).then_some(home);
    for PersistedSource {
        provider,
        connector,
        source,
    } in crate::connectors::persisted_provider_sources(cwd)
        .into_iter()
        .chain(crate::connectors::persisted_data_dir_sources(data_dir))
    {
        register_source_credential(
            &provider,
            &CredentialSource {
                connector,
                source,
                home: home.clone(),
            },
        );
    }
}

pub fn unregister_credential(provider: &str) {
    if let Ok(mut registry) = FIXED.write() {
        registry.remove(provider);
    }
}

pub fn forget_provider(provider: &str) {
    if let Ok(mut registry) = FIXED.write() {
        registry.remove(provider);
    }
    if let Ok(mut registry) = SOURCES.write() {
        registry.remove(provider);
    }
}

pub fn has_credential_source(provider: &str) -> bool {
    SOURCES
        .read()
        .map(|registry| registry.contains_key(provider))
        .unwrap_or(false)
}

pub fn is_endpoint_bound(provider: &str) -> bool {
    has_credential_source(provider) || keyed_provider(provider).is_some()
}

pub fn has_credential(provider: &str) -> bool {
    has_credential_source(provider) || fixed_credential(provider).is_some()
}

/// Variables of a manually entered credential, never a synchronized source.
pub fn credential_env(provider: &str) -> BTreeMap<String, String> {
    if has_credential_source(provider) {
        return BTreeMap::new();
    }
    fixed_credential(provider)
        .map(|credential| credential.env)
        .unwrap_or_default()
}

pub fn resolve_credential(provider: &str) -> Result<Option<ResolvedCredential>, String> {
    let source = SOURCES
        .read()
        .ok()
        .and_then(|registry| registry.get(provider).cloned());
    if let Some(reference) = source {
        let home = reference.home.clone().unwrap_or_default();
        let credential =
            crate::connectors::extract_credential(&reference.connector, &reference.source, &home)
                .map_err(|error| error.to_string())?;
        if credential.provider != provider {
            return Err(format!(
                "connector source '{}' no longer belongs to provider '{provider}'",
                reference.source
            ));
        }
        if credential.api_key.trim().is_empty() {
            return Err("empty credential".to_owned());
        }
        let mut env = credential.env.clone().unwrap_or_default();
        if !credential.api_key_env.is_empty() {
            env.insert(credential.api_key_env.clone(), credential.api_key.clone());
        }
        return Ok(Some(ResolvedCredential {
            provider: provider.to_owned(),
            api_key: credential.api_key,
            api_key_env: (!credential.api_key_env.is_empty())
                .then_some(credential.api_key_env.clone()),
            base_url: (!credential.base_url.is_empty()).then_some(credential.base_url.clone()),
            env,
            endpoint_bound: true,
        }));
    }
    let Some(fixed) = fixed_credential(provider) else {
        return Ok(None);
    };
    Ok(Some(ResolvedCredential {
        provider: provider.to_owned(),
        api_key: fixed.api_key,
        api_key_env: fixed.api_key_env,
        base_url: fixed.base_url,
        env: fixed.env,
        endpoint_bound: is_endpoint_bound(provider),
    }))
}

pub fn registered_providers() -> Vec<String> {
    let mut names: Vec<String> = SOURCES
        .read()
        .map(|registry| registry.keys().cloned().collect())
        .unwrap_or_default();
    if let Ok(fixed) = FIXED.read() {
        for name in fixed.keys() {
            if !names.contains(name) {
                names.push(name.clone());
            }
        }
    }
    names
}

pub fn clear_credentials() {
    clear_keyed_providers();
    if let Ok(mut registry) = FIXED.write() {
        registry.clear();
    }
    if let Ok(mut registry) = SOURCES.write() {
        registry.clear();
    }
}
