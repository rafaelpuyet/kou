//! Provider connectors: detect credentials already installed on the machine, report what can be
//! imported without ever exposing secrets, and hand over the credential on demand.
//!
//! Gateway wiring (when attached):
//! - `GET /connectors` without `detect=1`: `declare_entries(&home)` (`ConnectorEntry::Declaration`).
//! - `GET /connectors?detect=1`: `detect_entries(&home)` (`ConnectorEntry::Report`).
//! - `POST /connectors/import`: `import_and_probe(transport, connector, source, home)`; extraction
//!   errors map to `400 import_failed`, and the response is a protocol `ConnectorImportResponse`
//!   with the key and environment variables omitted.

use std::path::Path;

pub mod catalog;
pub mod codex;
pub mod models;
pub mod opencode;
pub mod probe;
pub mod read;
pub mod sources;
pub mod store;
pub mod transport;
pub mod types;

pub use catalog::{label_of, provider_for, provider_id_of};
pub use codex::CodexConnector;
pub use models::{
    ModelContext, decision_rows, fetch_catalog_models, fetch_decision_models, model_ids,
    opencode_service, served_models,
};
pub use opencode::{OPENCODE, OPENCODE_ZEN, OpencodeConnector};
pub use probe::{
    AddressProbe, test_address, test_address_with_clock, test_credential,
    test_credential_with_clock,
};
pub use read::{first_existing, jwt_expiry, read_json, text};
pub use sources::{
    ErrorFn, ExtractFn, ReadOriginOptions, connector_source_refs, dismiss_provider,
    persist_provider_source, persisted_data_dir_sources, provider_dismissed,
    prune_removed_connector_entries, read_origin_sources, remove_provider_source,
};
pub use store::{persist_provider_entry, persisted_provider_sources, remove_provider_entry};
pub use transport::{ProbeRequestOptions, ProbeTransport, ReqwestProbeTransport};
pub use types::{
    Companion, Connector, ConnectorCredential, ConnectorDeclaration, ConnectorEntry,
    ConnectorError, ConnectorImportResponse, ConnectorKind, ConnectorReport, ConnectorSource,
    ConnectorStatus, CredentialSource, CredentialTest, OriginSource, PersistOutcome,
    PersistedSource, ProtocolConnectorCredential, ProviderEntry, ProviderSourceRef, RemoveOutcome,
    path_text, user_home,
};

static CODEX: CodexConnector = CodexConnector;

pub fn connectors() -> [&'static dyn Connector; 2] {
    [&CODEX, &OPENCODE]
}

pub fn connector_by_id(id: &str) -> Option<&'static dyn Connector> {
    let zen: &'static dyn Connector = &OPENCODE_ZEN;
    connectors()
        .into_iter()
        .chain(std::iter::once(zen))
        .find(|connector| connector.id() == id)
}

/// Accounts that pay for a second provider, which is linked and unlinked with the account.
pub fn companion_of(reference: &ProviderSourceRef) -> Option<Companion> {
    let id = match reference.connector.as_str() {
        "opencode" => "opencode-zen",
        _ => return None,
    };
    let account = match reference.source.find(':') {
        Some(index) => &reference.source[index + 1..],
        None => reference.source.as_str(),
    };
    Some(Companion {
        provider: id.to_owned(),
        connector: id.to_owned(),
        source: format!("{id}:{account}"),
    })
}

/// What the app renders: each connector with what it found, without secrets.
pub fn detect_connectors(home: &str) -> Vec<ConnectorReport> {
    connectors()
        .into_iter()
        .map(|connector| {
            if home.is_empty() {
                return ConnectorReport {
                    id: connector.id().to_owned(),
                    label: connector.label().to_owned(),
                    reads: Vec::new(),
                    found: false,
                    sources: Vec::new(),
                    detail: Some("no-home".to_owned()),
                };
            }
            let path = Path::new(home);
            connector.detect(path).unwrap_or_else(|_| ConnectorReport {
                id: connector.id().to_owned(),
                label: connector.label().to_owned(),
                reads: connector.reads(path),
                found: false,
                sources: Vec::new(),
                detail: Some("failed".to_owned()),
            })
        })
        .collect()
}

/// Re-reads the credential from the source. Nothing is copied to our own store.
pub fn extract_credential(
    connector_id: &str,
    source_id: &str,
    home: &str,
) -> Result<ConnectorCredential, ConnectorError> {
    let connector = connector_by_id(connector_id).ok_or(ConnectorError::UnknownConnector)?;
    if home.is_empty() {
        return Err(ConnectorError::NoHome);
    }
    let mut credential = connector.extract(Path::new(home), source_id)?;
    credential.source = Some(CredentialSource {
        connector: connector_id.to_owned(),
        source: source_id.to_owned(),
        home: Some(home.to_owned()),
    });
    Ok(credential)
}

/// The provider a connector's source belongs to, even when that source cannot be read right now.
pub fn provider_of_connector(connector_id: &str) -> Option<&'static str> {
    match connector_id {
        "codex" => Some("codex"),
        "opencode" => Some("opencode"),
        "opencode-zen" => Some("opencode-zen"),
        _ => None,
    }
}

/// Which connectors exist and which paths they read, without touching disk: the consent step.
pub fn declare_connectors(home: &str) -> Vec<ConnectorDeclaration> {
    connectors()
        .into_iter()
        .map(|connector| ConnectorDeclaration {
            id: connector.id().to_owned(),
            label: connector.label().to_owned(),
            reads: if home.is_empty() {
                Vec::new()
            } else {
                connector.reads(Path::new(home))
            },
        })
        .collect()
}

pub fn declare_entries(home: &str) -> Vec<ConnectorEntry> {
    declare_connectors(home)
        .into_iter()
        .map(ConnectorEntry::Declaration)
        .collect()
}

pub fn detect_entries(home: &str) -> Vec<ConnectorEntry> {
    detect_connectors(home)
        .into_iter()
        .map(ConnectorEntry::Report)
        .collect()
}

/// Builds the non-secret import response: the key and environment never travel back, and a
/// failed probe keeps only a generic code.
pub fn import_response(
    credential: &ConnectorCredential,
    test: Option<CredentialTest>,
) -> ConnectorImportResponse {
    ConnectorImportResponse {
        provider: credential.provider.clone(),
        base_url: credential.base_url.clone(),
        api: credential.api.clone(),
        api_key_env: credential.api_key_env.clone(),
        api_key: String::new(),
        models: credential.models.clone(),
        env: None,
        test: test.map(|test| {
            if test.ok {
                CredentialTest {
                    ok: true,
                    model: test.model,
                    ms: test.ms,
                    error: None,
                }
            } else {
                CredentialTest {
                    ok: false,
                    model: test.model,
                    ms: test.ms,
                    error: Some("test_failed".to_owned()),
                }
            }
        }),
    }
}

/// Extracts a credential from its source and probes it; a failed probe does not undo the link.
pub async fn import_and_probe(
    transport: &dyn ProbeTransport,
    connector_id: &str,
    source_id: &str,
    home: &str,
) -> Result<ConnectorImportResponse, ConnectorError> {
    let credential = extract_credential(connector_id, source_id, home)?;
    let test = test_credential(transport, &credential).await;
    Ok(import_response(&credential, Some(test)))
}
