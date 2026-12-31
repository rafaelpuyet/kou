//! Restores linked provider accounts at startup from their non-secret source references.
use std::collections::BTreeMap;
use std::path::Path;

use crate::connectors::{
    Connector, CredentialSource, OPENCODE_ZEN, ProviderSourceRef, ReadOriginOptions, companion_of,
    connector_source_refs, dismiss_provider, extract_credential, persist_provider_entry,
    persist_provider_source, persisted_data_dir_sources, provider_dismissed, provider_of_connector,
    read_origin_sources, remove_provider_source,
};
use crate::llm::credentials::{
    forget_provider, has_credential_source, register_credential, register_source_credential,
};
use crate::llm::keyed_providers::keyed_providers;

fn credential_source(reference: &ProviderSourceRef) -> CredentialSource {
    CredentialSource {
        connector: reference.connector.clone(),
        source: reference.source.clone(),
        home: None,
    }
}

/// Makes the second provider of a linked account available, listed but never selected.
pub fn link_companion(
    reference: &ProviderSourceRef,
    data_dir: &Path,
    cwd: &Path,
) -> Option<String> {
    let companion = companion_of(reference)?;
    let source = ProviderSourceRef {
        connector: companion.connector.clone(),
        source: companion.source.clone(),
    };
    persist_provider_source(&companion.provider, &source, data_dir);
    persist_provider_entry(&companion.provider, cwd, &[], Some(&source));
    register_source_credential(&companion.provider, &credential_source(&source));
    Some(companion.provider)
}

/// Registers linked accounts with the configured environment, working directory and home.
pub fn restore_accounts_with(
    data_dir: &Path,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    home: &str,
) {
    let on_error = |_source: &str, _reason: &str| {};
    let declared = read_origin_sources(&ReadOriginOptions {
        data_dir,
        cwd,
        env,
        home,
        extract: None,
        on_error: Some(&on_error),
    });
    let origin_sources: Vec<_> = declared
        .into_iter()
        .filter(|origin| {
            let provider = origin
                .credential
                .as_ref()
                .map(|credential| credential.provider.clone())
                .or_else(|| provider_of_connector(&origin.connector).map(str::to_owned));
            provider
                .map(|provider| !provider_dismissed(&provider, data_dir))
                .unwrap_or(true)
        })
        .collect();
    let mut origin_providers = Vec::new();
    for origin in &origin_sources {
        if let Some(credential) = &origin.credential {
            register_credential(credential);
            origin_providers.push(credential.provider.clone());
            continue;
        }
        if let Some(provider) = provider_of_connector(&origin.connector) {
            register_source_credential(
                provider,
                &CredentialSource {
                    connector: origin.connector.clone(),
                    source: origin.source.clone(),
                    home: None,
                },
            );
        }
    }
    let mut installed: Vec<String> = crate::llm::providers::installation_catalog(cwd)
        .keys()
        .cloned()
        .collect();
    installed.extend(
        keyed_providers()
            .into_iter()
            .map(|provider| provider.provider),
    );
    for source in persisted_data_dir_sources(data_dir) {
        if installed.contains(&source.provider) {
            continue;
        }
        let reference = ProviderSourceRef {
            connector: source.connector.clone(),
            source: source.source.clone(),
        };
        persist_provider_entry(&source.provider, cwd, &[], Some(&reference));
        installed.push(source.provider);
    }
    for origin in &origin_sources {
        let companion = companion_of(&ProviderSourceRef {
            connector: origin.connector.clone(),
            source: origin.source.clone(),
        });
        let Some(companion) = companion else {
            continue;
        };
        if has_credential_source(&companion.provider)
            || provider_dismissed(&companion.provider, data_dir)
        {
            continue;
        }
        let reference = ProviderSourceRef {
            connector: origin.connector.clone(),
            source: origin.source.clone(),
        };
        if let Some(provider) = link_companion(&reference, data_dir, cwd) {
            origin_providers.push(provider);
        }
    }
    if !origin_providers.is_empty() {
        crate::log_info!(
            "[connectors] credentials synchronized: {}",
            origin_providers.join(", ")
        );
    }
}

/// The provider that is linked and unlinked together with this one.
pub fn companion_provider(provider: &str) -> Option<String> {
    companion_of(&ProviderSourceRef {
        connector: provider.to_owned(),
        source: String::new(),
    })
    .map(|companion| companion.provider)
}

/// Forgets the account of a removed provider. One found on this computer, or that comes with
/// another account, is remembered as removed so the next start does not bring it back.
pub fn unlink_provider(provider: &str, data_dir: &Path) {
    let comes_with_another = OPENCODE_ZEN.id() == provider;
    if comes_with_another
        || has_credential_source(provider)
        || provider_dismissed(provider, data_dir)
    {
        if let Err(error) = dismiss_provider(provider, data_dir) {
            crate::log_warn!("[connectors] {provider} may come back at the next start: {error}");
        }
    } else {
        remove_provider_source(provider, data_dir);
    }
    forget_provider(provider);
}

/// Restores linked accounts using the process environment, current directory and home.
pub fn restore_accounts(data_dir: &Path) {
    let env: BTreeMap<String, String> = std::env::vars().collect();
    let cwd = std::env::current_dir().unwrap_or_default();
    restore_accounts_with(
        data_dir,
        &cwd,
        &env,
        &crate::connectors::user_home(|name| std::env::var(name).ok()),
    );
}

/// Extracts a connector credential and registers it as the active provider account.
pub fn import_account(
    connector: &str,
    source: &str,
    data_dir: &Path,
    cwd: &Path,
    home: &str,
) -> Result<crate::connectors::ConnectorCredential, String> {
    let credential =
        extract_credential(connector, source, home).map_err(|error| error.to_string())?;
    let reference = credential.source.as_ref().map(|source| ProviderSourceRef {
        connector: source.connector.clone(),
        source: source.source.clone(),
    });
    if let Some(reference) = &reference {
        persist_provider_source(&credential.provider, reference, data_dir);
    }
    persist_provider_entry(
        &credential.provider,
        cwd,
        &credential.models,
        reference.as_ref(),
    );
    register_credential(&credential);
    if let Some(reference) = &reference {
        link_companion(reference, data_dir, cwd);
    }
    Ok(credential)
}

/// Lists the source references declared to the installation.
pub fn declared_sources(
    data_dir: &Path,
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> Vec<String> {
    connector_source_refs(data_dir, cwd, env)
}
