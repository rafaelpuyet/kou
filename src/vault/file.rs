use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use serde_json::Value;

use super::atomic::write_private_atomic;
use super::crypto::{StoredCredential, VaultError, open_credential};
use super::paths::{backup_file, vault_file};

fn unreadable(path: &Path, source: std::io::Error) -> VaultError {
    VaultError::Unreadable {
        path: path.to_path_buf(),
        source,
    }
}

pub fn read_text_optional(path: &Path) -> Result<Option<String>, VaultError> {
    match fs::read_to_string(path) {
        Ok(raw) => Ok(Some(raw)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(unreadable(path, error)),
    }
}

fn is_encrypted_field(value: &Value) -> bool {
    value.as_object().is_some_and(|object| {
        object.get("iv").is_some_and(Value::is_string)
            && object.get("data").is_some_and(Value::is_string)
    })
}

fn is_stored_credential(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    let has_text = |key: &str| object.get(key).is_some_and(Value::is_string);
    if !has_text("id") || !has_text("title") {
        return false;
    }
    match object.get("type").and_then(Value::as_str) {
        Some("login") => ["identifier", "domain", "password"]
            .iter()
            .all(|key| object.get(*key).is_some_and(is_encrypted_field)),
        Some("card") => {
            ["month", "year", "number", "cvv"]
                .iter()
                .all(|key| object.get(*key).is_some_and(is_encrypted_field))
                && object.get("domain").is_none_or(is_encrypted_field)
        }
        _ => false,
    }
}

/// A missing file is an empty vault; invalid JSON or a bad entry is a hard error so a later
/// save never erases credentials it could not read.
pub fn load_vault_file(path: &Path) -> Result<Vec<StoredCredential>, VaultError> {
    let Some(raw) = read_text_optional(path)? else {
        return Ok(Vec::new());
    };
    let parsed: Value =
        serde_json::from_str(&raw).map_err(|_| VaultError::Corrupted("invalid JSON".into()))?;
    let Some(items) = parsed.as_array() else {
        return Err(VaultError::Corrupted("expected an array".into()));
    };
    let mut stored = Vec::with_capacity(items.len());
    let mut invalid = Vec::new();
    for (index, item) in items.iter().enumerate() {
        if !is_stored_credential(item) {
            invalid.push(index);
            continue;
        }
        match serde_json::from_value::<StoredCredential>(item.clone()) {
            Ok(credential) => stored.push(credential),
            Err(_) => invalid.push(index),
        }
    }
    if !invalid.is_empty() {
        let noun = if invalid.len() == 1 {
            "entry"
        } else {
            "entries"
        };
        let indexes = invalid
            .iter()
            .map(usize::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        return Err(VaultError::Corrupted(format!(
            "{} invalid credential {noun} at index {indexes}",
            invalid.len()
        )));
    }
    Ok(stored)
}

pub fn load_vault(data_dir: &Path) -> Result<Vec<StoredCredential>, VaultError> {
    load_vault_file(&vault_file(data_dir))
}

pub fn save_vault(data_dir: &Path, credentials: &[StoredCredential]) -> Result<(), VaultError> {
    let json = serde_json::to_string_pretty(credentials)
        .map_err(|error| VaultError::Corrupted(error.to_string()))?;
    write_private_atomic(&vault_file(data_dir), &format!("{json}\n")).map_err(VaultError::Io)
}

/// Undoes an interrupted PIN change from the backup only when the key opens the backup and not
/// the current file. Read failures are logged and never abort the caller.
pub fn recover_vault_backup(data_dir: &Path, key: &[u8; 32], legacy: bool) {
    let backup = backup_file(data_dir);
    if !backup.exists() {
        return;
    }
    let result = (|| -> Result<(), VaultError> {
        let opens = |item: &StoredCredential| open_credential(item, key, legacy).is_ok();
        let current = load_vault(data_dir)?;
        if !current.is_empty() && current.iter().all(opens) {
            let _ = fs::remove_file(&backup);
            return Ok(());
        }
        let previous = load_vault_file(&backup)?;
        let emptied = current.is_empty() && vault_file(data_dir).exists();
        if emptied
            || current.iter().any(opens)
            || previous.is_empty()
            || !previous.iter().all(opens)
        {
            return Ok(());
        }
        save_vault(data_dir, &previous)?;
        let _ = fs::remove_file(&backup);
        crate::log_warn!("[vault] an interrupted PIN change was undone from its backup");
        Ok(())
    })();
    if let Err(error) = result {
        crate::log_warn!("[vault] backup not recovered: {error}");
    }
}
