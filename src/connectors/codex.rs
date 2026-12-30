//! The Codex auth file stores an API key, when loaded, and the plan session tokens. The key is
//! importable; the session is read on demand and never refreshed here.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use super::catalog::provider_for;
use super::read::{first_existing, jwt_expiry, read_json, text};
use super::types::{
    Connector, ConnectorCredential, ConnectorError, ConnectorKind, ConnectorReport,
    ConnectorSource, ConnectorStatus, path_text,
};

const RELATIVE_PATHS: [&str; 1] = [".codex/auth.json"];

pub struct CodexConnector;

fn version_of(home: &Path) -> String {
    let path = home.join(".codex/version.json");
    read_json(&path)
        .map(|file| text(file.get("latest_version")))
        .unwrap_or_default()
}

struct FoundSources {
    path: Option<PathBuf>,
    sources: Vec<ConnectorSource>,
    detail: Option<String>,
}

fn sources_of(home: &Path) -> FoundSources {
    let Some(path) = first_existing(home, &RELATIVE_PATHS) else {
        return FoundSources {
            path: None,
            sources: Vec::new(),
            detail: None,
        };
    };
    let Some(auth) = read_json(&path) else {
        return FoundSources {
            path: Some(path),
            sources: Vec::new(),
            detail: Some("unreadable-file".to_owned()),
        };
    };
    let routed = provider_for("codex").is_some();
    let status = if routed {
        ConnectorStatus::Ready
    } else {
        ConnectorStatus::Unrouted
    };
    let mut sources = Vec::new();
    if !text(auth.get("OPENAI_API_KEY")).is_empty() {
        sources.push(ConnectorSource {
            id: "codex:api-key".to_owned(),
            label: "OpenAI".to_owned(),
            kind: ConnectorKind::Key,
            status,
            provider: Some("codex".to_owned()),
            expires_at: None,
            detail: None,
        });
    }
    let access = nested_text(&auth, "tokens", "access_token");
    if !access.is_empty() {
        sources.push(ConnectorSource {
            id: "codex:session".to_owned(),
            label: "OpenAI · ChatGPT".to_owned(),
            kind: ConnectorKind::Oauth,
            status,
            provider: Some("codex".to_owned()),
            expires_at: jwt_expiry(&access),
            detail: None,
        });
    }
    if sources.is_empty() {
        FoundSources {
            path: Some(path),
            sources,
            detail: Some("no-credential".to_owned()),
        }
    } else {
        FoundSources {
            path: Some(path),
            sources,
            detail: None,
        }
    }
}

fn nested_text(map: &Map<String, Value>, holder: &str, key: &str) -> String {
    map.get(holder)
        .and_then(Value::as_object)
        .map(|record| text(record.get(key)))
        .unwrap_or_default()
}

fn record_of(auth: &Map<String, Value>) -> Map<String, Value> {
    auth.get("tokens")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

impl Connector for CodexConnector {
    fn id(&self) -> &'static str {
        "codex"
    }

    fn label(&self) -> &'static str {
        "Codex"
    }

    fn reads(&self, home: &Path) -> Vec<String> {
        RELATIVE_PATHS
            .iter()
            .map(|relative| path_text(&home.join(*relative)))
            .collect()
    }

    fn detect(&self, home: &Path) -> Result<ConnectorReport, ConnectorError> {
        let found = sources_of(home);
        Ok(ConnectorReport {
            id: self.id().to_owned(),
            label: self.label().to_owned(),
            reads: self.reads(home),
            found: found.path.is_some(),
            sources: found.sources,
            detail: found.detail,
        })
    }

    fn extract(&self, home: &Path, source_id: &str) -> Result<ConnectorCredential, ConnectorError> {
        let provider = provider_for("codex").ok_or(ConnectorError::UnknownProvider)?;
        let path = first_existing(home, &RELATIVE_PATHS).ok_or(ConnectorError::SourceNotFound)?;
        let auth = read_json(&path).ok_or(ConnectorError::SourceNotFound)?;
        let record = record_of(&auth);
        let access = match source_id {
            "codex:session" => text(record.get("access_token")),
            "codex:api-key" => text(auth.get("OPENAI_API_KEY")),
            _ => String::new(),
        };
        if access.is_empty() {
            return Err(ConnectorError::EmptyCredential);
        }
        let mut env = BTreeMap::new();
        env.insert("OPENAI_ACCESS_TOKEN".to_owned(), access.clone());
        let account_id = text(record.get("account_id"));
        if !account_id.is_empty() {
            env.insert("CHATGPT_ACCOUNT_ID".to_owned(), account_id);
        }
        let version = version_of(home);
        if !version.is_empty() {
            env.insert("CODEX_CLIENT_VERSION".to_owned(), version);
        }
        Ok(ConnectorCredential {
            provider: "codex".to_owned(),
            base_url: provider.base_url,
            api: provider.api,
            api_key_env: provider.api_key_env,
            api_key: access,
            models: provider.models.unwrap_or_default(),
            env: Some(env),
            source: None,
        })
    }
}
