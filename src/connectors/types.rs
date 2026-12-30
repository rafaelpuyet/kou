//! Data shapes shared by connectors, the gateway and the probe.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

pub use kou_protocol::{
    ConnectorCredential as ProtocolConnectorCredential, ConnectorDeclaration, ConnectorEntry,
    ConnectorImportResponse, ConnectorKind, ConnectorReport, ConnectorSource, ConnectorStatus,
    CredentialTest,
};

/// Provider entry known to a connector: the same shape as `providers.json`, without a secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEntry {
    pub label: String,
    #[serde(rename = "baseURL")]
    pub base_url: String,
    pub api: String,
    pub api_key_env: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models_query: Option<String>,
}

/// Where a credential came from, so it can be read again when it is used.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialSource {
    pub connector: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home: Option<String>,
}

/// The resolved credential, ready to configure the provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorCredential {
    pub provider: String,
    #[serde(rename = "baseURL")]
    pub base_url: String,
    pub api: String,
    pub api_key_env: String,
    pub api_key: String,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    /// Server-side routing only; it never travels through the wire shape.
    #[serde(skip)]
    pub source: Option<CredentialSource>,
}

impl ConnectorCredential {
    pub fn to_protocol(&self) -> ProtocolConnectorCredential {
        ProtocolConnectorCredential {
            provider: self.provider.clone(),
            base_url: self.base_url.clone(),
            api: self.api.clone(),
            api_key_env: self.api_key_env.clone(),
            api_key: self.api_key.clone(),
            models: self.models.clone(),
            env: self.env.clone(),
        }
    }
}

impl From<ConnectorCredential> for ProtocolConnectorCredential {
    fn from(credential: ConnectorCredential) -> Self {
        ProtocolConnectorCredential {
            provider: credential.provider,
            base_url: credential.base_url,
            api: credential.api,
            api_key_env: credential.api_key_env,
            api_key: credential.api_key,
            models: credential.models,
            env: credential.env,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderSourceRef {
    pub connector: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Companion {
    pub provider: String,
    pub connector: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OriginSource {
    pub connector: String,
    pub source: String,
    pub credential: Option<ConnectorCredential>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersistedSource {
    pub provider: String,
    pub connector: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersistOutcome {
    pub wrote: bool,
    pub path: std::path::PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoveOutcome {
    pub removed: bool,
    pub path: std::path::PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ConnectorError {
    #[error("unknown connector")]
    UnknownConnector,
    #[error("unknown provider")]
    UnknownProvider,
    #[error("no home")]
    NoHome,
    #[error("source not found")]
    SourceNotFound,
    #[error("empty credential")]
    EmptyCredential,
    #[error("failed")]
    Failed,
}

/// A connector resolves where the credential of a provider already installed on the machine
/// comes from. It detects, reports and delivers; it never writes foreign credentials.
pub trait Connector: Send + Sync {
    fn id(&self) -> &'static str;
    fn label(&self) -> &'static str;
    fn reads(&self, home: &Path) -> Vec<String>;
    fn detect(&self, home: &Path) -> Result<ConnectorReport, ConnectorError>;
    fn extract(&self, home: &Path, source_id: &str) -> Result<ConnectorCredential, ConnectorError>;
}

/// The home of the machine where the server runs.
pub fn user_home(env: impl Fn(&str) -> Option<String>) -> String {
    let from = |name: &str| {
        env(name)
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    from("USERPROFILE")
        .or_else(|| from("HOME"))
        .unwrap_or_default()
}

pub fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
