//! The official clients as the apps see them: what is on this computer and what the person allows.
use std::path::Path;

use kou_protocol::{OfficialClient, OfficialClientError, OfficialClientPatch, PlanLimits};

use crate::llm::native::access::{
    client_limits, client_settings, client_status, ensure_loaded, save_client_settings,
};
use crate::llm::native::client::NativeClient;
use crate::llm::native::{official_client, official_clients};

async fn view(client: &std::sync::Arc<dyn NativeClient>) -> OfficialClient {
    let status = client_status(client, false).await;
    let settings = client_settings(client.id());
    OfficialClient {
        id: client.id().as_str().to_owned(),
        label: client.label().to_owned(),
        installed: status.installed,
        signed_in: status.signed_in,
        version: status.version,
        enabled: settings.enabled,
    }
}

pub async fn list(data_dir: &Path) -> Vec<OfficialClient> {
    ensure_loaded(data_dir);
    let clients = official_clients();
    futures_util::future::join_all(clients.iter().map(view)).await
}

/// What is left of the plans in use.
pub async fn limits(data_dir: &Path) -> Vec<PlanLimits> {
    ensure_loaded(data_dir);
    let clients: Vec<_> = official_clients()
        .into_iter()
        .filter(|client| client_settings(client.id()).enabled)
        .collect();
    futures_util::future::join_all(clients.iter().map(|client| async move {
        let id = client.id().as_str();
        match client_limits(client).await {
            Some(value) => value.into_protocol(id),
            None => PlanLimits {
                id: id.to_owned(),
                plan: None,
                windows: None,
            },
        }
    }))
    .await
}

/// Undefined for a client the product does not know.
pub async fn change(
    data_dir: &Path,
    id: &str,
    patch: OfficialClientPatch,
    name_taken: impl Fn(&str) -> bool,
) -> Option<Result<OfficialClient, OfficialClientError>> {
    ensure_loaded(data_dir);
    let client = official_client(id)?;
    if patch.enabled == Some(true) {
        if name_taken(id) {
            return Some(Err(OfficialClientError::NameTaken));
        }
        let status = client_status(&client, true).await;
        if !status.installed {
            return Some(Err(OfficialClientError::NotInstalled));
        }
        if !status.signed_in {
            return Some(Err(OfficialClientError::SignedOut));
        }
    }
    if let Some(enabled) = patch.enabled {
        save_client_settings(data_dir, client.id(), enabled);
    }
    Some(Ok(view(&client).await))
}
