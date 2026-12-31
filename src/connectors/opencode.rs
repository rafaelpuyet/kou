//! The OpenCode account lives in `opencode.db` (the row with `active = 1` for each integration)
//! or, in older installations, in `auth.json` under `opencode-go` or `opencode`. Both forms hold
//! an API key or a session with refresh. Only the OpenCode account is offered, never BYOK keys of
//! other providers stored in the same files. The same account pays for the Go subscription and Zen.

use std::path::Path;

use rusqlite::{Connection, OpenFlags, params};
use serde_json::{Map, Value};

use super::catalog::provider_for;
use super::read::{first_existing, iso_from_millis, read_json, text};
use super::types::{
    Connector, ConnectorCredential, ConnectorError, ConnectorKind, ConnectorReport,
    ConnectorSource, ConnectorStatus, path_text,
};

const ACCOUNT_IDS: [&str; 2] = ["opencode-go", "opencode"];
const ACTIVE_ID: &str = "active";

const RELATIVE_PATHS: [&str; 4] = [
    ".local/share/opencode/auth.json",
    ".config/opencode/auth.json",
    "AppData/Local/opencode/auth.json",
    ".opencode/auth.json",
];

const DB_PATHS: [&str; 4] = [
    ".local/share/opencode/opencode.db",
    ".config/opencode/opencode.db",
    "AppData/Local/opencode/opencode.db",
    ".opencode/opencode.db",
];

pub struct OpencodeConnector {
    id: &'static str,
    label: &'static str,
}

pub static OPENCODE: OpencodeConnector = OpencodeConnector {
    id: "opencode",
    label: "OpenCode",
};

pub static OPENCODE_ZEN: OpencodeConnector = OpencodeConnector {
    id: "opencode-zen",
    label: "OpenCode Zen",
};

fn is_account_id(value: &str) -> bool {
    ACCOUNT_IDS.contains(&value)
}

fn iso_of(value: Option<&Value>) -> Option<String> {
    let ms = match value? {
        Value::Number(number) => number.as_f64(),
        Value::String(raw) => raw.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    if !ms.is_finite() || ms <= 0.0 {
        return None;
    }
    iso_from_millis(ms as i64)
}

fn kind_of(entry: &Map<String, Value>) -> ConnectorKind {
    if text(entry.get("type")) == "oauth" {
        ConnectorKind::Oauth
    } else {
        ConnectorKind::Key
    }
}

fn secret_of(entry: &Map<String, Value>, kind: ConnectorKind) -> String {
    match kind {
        ConnectorKind::Oauth => text(entry.get("access")),
        ConnectorKind::Key => text(entry.get("key")),
    }
}

fn source_of(
    provider: &str,
    label: &str,
    account_id: &str,
    entry: &Map<String, Value>,
) -> ConnectorSource {
    let kind = kind_of(entry);
    let secret = secret_of(entry, kind);
    let id = format!("{provider}:{account_id}");
    if secret.is_empty() {
        return ConnectorSource {
            id,
            label: label.to_owned(),
            kind,
            status: ConnectorStatus::Unreadable,
            provider: None,
            expires_at: None,
            detail: Some("empty-credential".to_owned()),
        };
    }
    let expires_at = if kind == ConnectorKind::Oauth {
        iso_of(entry.get("expires"))
    } else {
        None
    };
    ConnectorSource {
        id,
        label: label.to_owned(),
        kind,
        status: ConnectorStatus::Ready,
        provider: Some(provider.to_owned()),
        expires_at,
        detail: None,
    }
}

struct StoredCredential {
    kind: ConnectorKind,
    secret: String,
    expires_at: Option<String>,
}

fn stored_credential(value: Option<&Value>) -> Option<StoredCredential> {
    let owned;
    let parsed = match value? {
        Value::String(raw) => {
            owned = serde_json::from_str::<Value>(raw).ok()?;
            &owned
        }
        other => other,
    };
    let entry = parsed.as_object()?;
    let kind = kind_of(entry);
    let secret = secret_of(entry, kind);
    let expires_at = if kind == ConnectorKind::Oauth {
        iso_of(entry.get("expires"))
    } else {
        None
    };
    Some(StoredCredential {
        kind,
        secret,
        expires_at,
    })
}

fn active_credential(connector_id: &str, home: &Path) -> Option<StoredCredential> {
    let path = first_existing(home, &DB_PATHS)?;
    let integrations: [&str; 2] = if connector_id == "opencode-zen" {
        ["opencode", "opencode-go"]
    } else {
        ["opencode-go", "opencode"]
    };
    let connection = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let mut statement = connection
        .prepare(
            "select value from credential where active = 1 and integration_id in (?, ?) \
             order by case integration_id when ? then 0 when ? then 1 end limit 1",
        )
        .ok()?;
    let mut rows = statement
        .query(params![
            integrations[0],
            integrations[1],
            integrations[0],
            integrations[1]
        ])
        .ok()?;
    let row = rows.next().ok()??;
    let value: Option<String> = row.get(0).ok()?;
    stored_credential(Some(&Value::String(value?)))
}

struct FoundSources {
    path: Option<std::path::PathBuf>,
    sources: Vec<ConnectorSource>,
    detail: Option<String>,
}

fn sources_of(provider: &str, label: &str, home: &Path) -> FoundSources {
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
    for account_id in ACCOUNT_IDS {
        if let Some(entry) = auth.get(account_id).and_then(Value::as_object) {
            return FoundSources {
                path: Some(path),
                sources: vec![source_of(provider, label, account_id, entry)],
                detail: None,
            };
        }
    }
    FoundSources {
        path: Some(path),
        sources: Vec::new(),
        detail: Some("no-own-account".to_owned()),
    }
}

fn credential_for(id: &str, api_key: String) -> Result<ConnectorCredential, ConnectorError> {
    let provider = provider_for(id).ok_or(ConnectorError::UnknownProvider)?;
    Ok(ConnectorCredential {
        provider: id.to_owned(),
        base_url: provider.base_url,
        api: provider.api,
        api_key_env: provider.api_key_env,
        api_key,
        models: provider.models.unwrap_or_default(),
        env: None,
        source: None,
    })
}

impl Connector for OpencodeConnector {
    fn id(&self) -> &'static str {
        self.id
    }

    fn label(&self) -> &'static str {
        self.label
    }

    fn reads(&self, home: &Path) -> Vec<String> {
        RELATIVE_PATHS
            .iter()
            .chain(DB_PATHS.iter())
            .map(|relative| path_text(&home.join(*relative)))
            .collect()
    }

    fn detect(&self, home: &Path) -> Result<ConnectorReport, ConnectorError> {
        if let Some(active) = active_credential(self.id, home) {
            let empty = active.secret.is_empty();
            let source = ConnectorSource {
                id: format!("{}:{ACTIVE_ID}", self.id),
                label: self.label.to_owned(),
                kind: active.kind,
                status: if empty {
                    ConnectorStatus::Unreadable
                } else {
                    ConnectorStatus::Ready
                },
                provider: Some(self.id.to_owned()),
                expires_at: active.expires_at,
                detail: empty.then(|| "empty-credential".to_owned()),
            };
            return Ok(ConnectorReport {
                id: self.id.to_owned(),
                label: self.label.to_owned(),
                reads: self.reads(home),
                found: true,
                sources: vec![source],
                detail: None,
            });
        }
        let found = sources_of(self.id, self.label, home);
        Ok(ConnectorReport {
            id: self.id.to_owned(),
            label: self.label.to_owned(),
            reads: self.reads(home),
            found: found.path.is_some(),
            sources: found.sources,
            detail: found.detail,
        })
    }

    fn extract(&self, home: &Path, source_id: &str) -> Result<ConnectorCredential, ConnectorError> {
        let prefix = format!("{}:", self.id);
        let account_id = source_id.strip_prefix(prefix.as_str()).unwrap_or("");
        if account_id != ACTIVE_ID && !is_account_id(account_id) {
            return Err(ConnectorError::UnknownProvider);
        }
        if provider_for(self.id).is_none() {
            return Err(ConnectorError::UnknownProvider);
        }
        if let Some(active) = active_credential(self.id, home) {
            if active.secret.is_empty() {
                return Err(ConnectorError::EmptyCredential);
            }
            return credential_for(self.id, active.secret);
        }
        if account_id == ACTIVE_ID {
            return Err(ConnectorError::SourceNotFound);
        }
        let path = first_existing(home, &RELATIVE_PATHS).ok_or(ConnectorError::SourceNotFound)?;
        let auth = read_json(&path).ok_or(ConnectorError::SourceNotFound)?;
        let Some(entry) = auth.get(account_id).and_then(Value::as_object) else {
            return Err(ConnectorError::SourceNotFound);
        };
        let kind = kind_of(entry);
        let api_key = secret_of(entry, kind);
        if api_key.is_empty() {
            return Err(ConnectorError::EmptyCredential);
        }
        credential_for(self.id, api_key)
    }
}
