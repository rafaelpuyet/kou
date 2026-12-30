use std::path::Path;

use serde_json::{Map, Value, json};

use crate::vault::{
    CredentialSummary, NewCredential, VaultAccess, VaultError, VaultStatus, add_credential,
    extract_base_domain, list_credentials, lock_vault, logins_for_site, normalize_card_input,
    normalize_login_input, remove_credential, require_vault_unlocked, unlock_vault,
    update_credential, vault_access, vault_status,
};

use super::params::opt_string;
use super::registry::ToolError;

pub(crate) fn credential_id(args: &Value) -> Option<String> {
    for key in ["id", "credentialId"] {
        if let Some(Value::String(value)) = args.get(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn normalized_credential(args: &Value) -> Result<NewCredential, VaultError> {
    let Some(object): Option<&Map<String, Value>> = args.as_object() else {
        return Err(VaultError::InvalidType);
    };
    match object.get("type").and_then(Value::as_str) {
        Some("login") => normalize_login_input(object),
        Some("card") => normalize_card_input(object),
        _ => Err(VaultError::InvalidType),
    }
}

pub(crate) fn outcome<T>(result: Result<T, VaultError>, build: impl FnOnce(T) -> Value) -> Value {
    match result {
        Ok(value) => build(value),
        Err(error) => vault_error(error),
    }
}

fn summary_json(summary: &CredentialSummary) -> Value {
    json!({"id": summary.id, "title": summary.title, "type": summary.kind})
}

fn summaries_json(credentials: &[CredentialSummary]) -> Vec<Value> {
    credentials.iter().map(summary_json).collect()
}

pub(crate) fn status_json(status: VaultStatus) -> Value {
    json!({
        "hasPin": status.has_pin,
        "unlocked": status.unlocked,
        "locked": status.locked,
        "legacy": status.legacy,
        "lockoutUntil": status.lockout_until,
        "retryAfterSeconds": status.retry_after_seconds,
    })
}

pub(crate) fn vault_error_json(error: VaultError) -> Value {
    vault_error(error)
}

pub(crate) fn vault_error(error: VaultError) -> Value {
    let mut output = json!({
        "error": error.to_string(),
        "code": error.code(),
    });
    if let Some(seconds) = error.retry_after_seconds() {
        output["retryAfterSeconds"] = json!(seconds);
    }
    if let Some(until) = error.lockout_until() {
        output["lockoutUntil"] = json!(until);
    }
    output
}

fn get_action(data_dir: &Path, args: &Value) -> Result<Value, ToolError> {
    let Some(id) = credential_id(args) else {
        return Ok(json!({"error": "id is required", "code": "invalid_field"}));
    };
    let credentials = match list_credentials(data_dir) {
        Ok(credentials) => credentials,
        Err(error) => return Ok(vault_error(error)),
    };
    match credentials.into_iter().find(|item| item.id == id) {
        Some(summary) => Ok(json!({"ok": true, "credential": summary_json(&summary)})),
        None => Ok(json!({
            "error": format!("credential not found: {id}"),
            "code": "not_found"
        })),
    }
}

fn add_action(data_dir: &Path, args: &Value) -> Result<Value, ToolError> {
    if let Err(error) = require_vault_unlocked(data_dir) {
        return Ok(vault_error(error));
    }
    let credential = match normalized_credential(args) {
        Ok(credential) => credential,
        Err(error) => return Ok(vault_error(error)),
    };
    Ok(outcome(
        add_credential(data_dir, credential),
        |summary| json!({"ok": true, "credential": summary_json(&summary)}),
    ))
}

fn update_action(data_dir: &Path, args: &Value) -> Result<Value, ToolError> {
    let Some(id) = credential_id(args) else {
        return Ok(json!({"error": "id is required", "code": "invalid_field"}));
    };
    if let Err(error) = require_vault_unlocked(data_dir) {
        return Ok(vault_error(error));
    }
    let credential = match normalized_credential(args) {
        Ok(credential) => credential,
        Err(error) => return Ok(vault_error(error)),
    };
    match update_credential(data_dir, &id, credential) {
        Ok(Some(summary)) => Ok(json!({"ok": true, "credential": summary_json(&summary)})),
        Ok(None) => Ok(json!({
            "error": format!("credential not found: {id}"),
            "code": "not_found"
        })),
        Err(error) => Ok(vault_error(error)),
    }
}

fn remove_action(data_dir: &Path, args: &Value) -> Result<Value, ToolError> {
    let Some(id) = credential_id(args) else {
        return Ok(json!({"error": "id is required", "code": "invalid_field"}));
    };
    if let Err(error) = require_vault_unlocked(data_dir) {
        return Ok(vault_error(error));
    }
    match remove_credential(data_dir, &id) {
        Ok(true) => Ok(json!({"ok": true})),
        Ok(false) => Ok(json!({
            "error": format!("credential not found: {id}"),
            "code": "not_found"
        })),
        Err(error) => Ok(vault_error(error)),
    }
}

/// The metadata actions that need no browser.
pub(crate) fn metadata_action(data_dir: &Path, args: &Value) -> Result<Value, ToolError> {
    let action = opt_string(args, "action")?.unwrap_or_default();
    match action.as_str() {
        "status" => Ok(match vault_status(data_dir) {
            Ok(status) => status_json(status),
            Err(error) => vault_error(error),
        }),
        "unlock" => {
            let pin = opt_string(args, "pin")?.unwrap_or_default();
            Ok(match unlock_vault(data_dir, &pin) {
                Ok(status) => status_json(status),
                Err(error) => vault_error(error),
            })
        }
        "lock" => {
            lock_vault(data_dir);
            Ok(match vault_status(data_dir) {
                Ok(status) => status_json(status),
                Err(error) => vault_error(error),
            })
        }
        "list" => Ok(outcome(
            list_credentials(data_dir),
            |credentials| json!({"credentials": summaries_json(&credentials)}),
        )),
        "get" => get_action(data_dir, args),
        "add" => add_action(data_dir, args),
        "update" => update_action(data_dir, args),
        "remove" => remove_action(data_dir, args),
        other => Ok(json!({"error": format!("unrecognized action: {other}")})),
    }
}

/// The browser-aware `list`: adds the open page and which credentials fit it.
pub(crate) fn list_with_browser(data_dir: &Path, raw_site: &str) -> Result<Value, VaultError> {
    let page = extract_base_domain(raw_site);
    let access = vault_access(data_dir)?;
    if matches!(access, VaultAccess::Unconfigured { .. }) {
        return Ok(json!({
            "credentials": [],
            "error": "the vault has no PIN yet; the person has to create one in Settings"
        }));
    }
    let saved = list_credentials(data_dir)?;
    let mut output = Map::new();
    if !page.is_empty() {
        output.insert("page".to_owned(), json!(page));
    }
    if matches!(access, VaultAccess::Locked { .. }) {
        output.insert("locked".to_owned(), json!(true));
        output.insert("credentials".to_owned(), json!(summaries_json(&saved)));
        output.insert(
            "note".to_owned(),
            json!("The vault is locked, which is normal. Open the site's page, choose by title and call fill: the person is asked for the PIN in the approval."),
        );
        return Ok(Value::Object(output));
    }
    let here = logins_for_site(data_dir, &page)?;
    let mut credentials: Vec<Value> = saved
        .iter()
        .map(|summary| {
            let usable = if summary.kind == "card" {
                !page.is_empty()
            } else {
                here.contains(&summary.id)
            };
            json!({
                "id": summary.id,
                "title": summary.title,
                "type": summary.kind,
                "usableHere": usable,
            })
        })
        .collect();
    credentials.sort_by_key(|item| {
        if item["usableHere"] == json!(true) {
            if item["type"] == json!("login") { 0 } else { 1 }
        } else {
            2
        }
    });
    output.insert("credentials".to_owned(), json!(credentials));
    if page.is_empty() {
        output.insert(
            "note".to_owned(),
            json!("No site is open: open the sign-in or payment page first."),
        );
    }
    Ok(Value::Object(output))
}
