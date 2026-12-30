use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use rand::Rng;
use serde::Serialize;

use super::atomic::write_private_atomic;
use super::auto_crypto::{open_auto, seal_auto};
use super::crypto::{
    Credential, EncryptedField, StoredCredential, VaultError, open_credential, seal_credential,
    vault_key, vault_key_configured_from_env, vault_key_from_env,
};
use super::file::load_vault;
use super::lockout::load_pin;
use super::paths::{auto_key_file, pin_file};
use super::state::{take_pin_entry, unlocked_key, with_vault_lock};
use super::types::{AutoUse, CredentialSummary, NewCredential};
use super::validate::extract_base_domain;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum VaultAccess {
    Unlocked,
    Legacy,
    Locked { message: String },
    Unconfigured { message: String },
}

impl VaultAccess {
    pub fn message(&self) -> Option<&str> {
        match self {
            VaultAccess::Locked { message } | VaultAccess::Unconfigured { message } => {
                Some(message)
            }
            _ => None,
        }
    }
}

fn summary(stored: &StoredCredential) -> CredentialSummary {
    let kind = match stored {
        StoredCredential::Login { .. } => "login",
        StoredCredential::Card { .. } => "card",
    };
    let title = match stored {
        StoredCredential::Login { title, .. } | StoredCredential::Card { title, .. } => title,
    };
    CredentialSummary {
        id: stored.id().to_owned(),
        title: title.clone(),
        kind: kind.to_owned(),
    }
}

fn random_uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = |slice: &[u8]| {
        slice
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    };
    format!(
        "{}-{}-{}-{}-{}",
        hex(&bytes[0..4]),
        hex(&bytes[4..6]),
        hex(&bytes[6..8]),
        hex(&bytes[8..10]),
        hex(&bytes[10..16])
    )
}

fn resolve_key(data_dir: &Path) -> Result<([u8; 32], bool), VaultError> {
    if load_pin(data_dir)?.is_some() {
        let key = unlocked_key(data_dir).ok_or(VaultError::VaultLocked)?;
        Ok((key, false))
    } else {
        Ok((vault_key_from_env()?, true))
    }
}

/// Tells whether the vault can be used right now without throwing.
pub fn vault_access(data_dir: &Path) -> Result<VaultAccess, VaultError> {
    if load_pin(data_dir)?.is_some() {
        if unlocked_key(data_dir).is_some() {
            Ok(VaultAccess::Unlocked)
        } else {
            Ok(VaultAccess::Locked {
                message: "vault is locked — unlock it in Settings".into(),
            })
        }
    } else if vault_key_configured_from_env() {
        Ok(VaultAccess::Legacy)
    } else {
        Ok(VaultAccess::Unconfigured {
            message: "vault locked — set a PIN in Settings".into(),
        })
    }
}

/// Every fill asks for the PIN, also while the vault is open; only a legacy vault has none.
pub fn fill_asks_pin(data_dir: &Path) -> bool {
    pin_file(data_dir).exists() || !vault_key_configured_from_env()
}

pub fn require_vault_unlocked(data_dir: &Path) -> Result<(), VaultError> {
    match vault_access(data_dir)? {
        VaultAccess::Locked { .. } => Err(VaultError::VaultLocked),
        VaultAccess::Unconfigured { .. } => Err(VaultError::VaultPinNotSet),
        VaultAccess::Unlocked | VaultAccess::Legacy => Ok(()),
    }
}

pub fn vault_locked_message(data_dir: &Path) -> Result<Option<String>, VaultError> {
    Ok(vault_access(data_dir)?.message().map(str::to_owned))
}

/// Throws unless the person entered the PIN after that moment, and uses that entry up.
pub fn require_pin_since(data_dir: &Path, since: u64) -> Result<(), VaultError> {
    require_vault_unlocked(data_dir)?;
    if pin_file(data_dir).exists() && !take_pin_entry(data_dir, since) {
        return Err(VaultError::PinApprovalRequired);
    }
    Ok(())
}

/// Returns only non-sensitive identity and seals the credential field by field.
pub fn add_credential(
    data_dir: &Path,
    credential: NewCredential,
) -> Result<CredentialSummary, VaultError> {
    with_vault_lock(|| {
        let (key, _) = resolve_key(data_dir)?;
        let id = random_uuid_v4();
        let summary = CredentialSummary {
            id: id.clone(),
            title: credential.title().to_owned(),
            kind: credential.kind().to_owned(),
        };
        let full = credential.with_id(id);
        let mut stored = load_vault(data_dir)?;
        stored.push(seal_credential(&full, &key));
        super::file::save_vault(data_dir, &stored)?;
        Ok(summary)
    })
}

/// Null when nothing is used without asking on this computer yet.
fn read_auto_key(data_dir: &Path) -> Option<[u8; 32]> {
    let raw = fs::read_to_string(auto_key_file(data_dir)).ok()?;
    let trimmed = raw.trim();
    if trimmed.len() != 64 {
        return None;
    }
    vault_key(trimmed).ok()
}

/// With the PIN every credential opens; without it, only what the person lets Kou use without
/// asking.
fn open_any(data_dir: &Path, stored: &StoredCredential) -> Result<Credential, VaultError> {
    if let Some(key) = read_auto_key(data_dir)
        && let Some(credential) = open_auto(stored, &key)
    {
        return Ok(credential);
    }
    let (key, legacy) = resolve_key(data_dir)?;
    open_credential(stored, &key, legacy)
}

fn set_stored_auto(stored: &mut StoredCredential, auto: Option<EncryptedField>) {
    match stored {
        StoredCredential::Login { auto: slot, .. } | StoredCredential::Card { auto: slot, .. } => {
            *slot = auto
        }
    }
}

/// Changes how one credential is used without asking; false when it is not there or `change`
/// gives it up. `change` returns `None` to give up, `Some(None)` to ask again and
/// `Some(Some(rule))` to allow it.
pub fn change_auto(
    data_dir: &Path,
    id: &str,
    change: impl FnOnce(&Credential) -> Result<Option<Option<AutoUse>>, VaultError>,
) -> Result<bool, VaultError> {
    with_vault_lock(|| {
        let mut all = load_vault(data_dir)?;
        let target = id.trim();
        let Some(index) = all.iter().position(|item| item.id() == target) else {
            return Ok(false);
        };
        let credential = open_any(data_dir, &all[index])?;
        let Some(next) = change(&credential)? else {
            return Ok(false);
        };
        let Some(rule) = next else {
            set_stored_auto(&mut all[index], None);
            super::file::save_vault(data_dir, &all)?;
            return Ok(true);
        };
        let key = match read_auto_key(data_dir) {
            Some(key) => key,
            None => {
                let mut key = [0u8; 32];
                rand::rng().fill(&mut key);
                let hex: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
                write_private_atomic(&auto_key_file(data_dir), &format!("{hex}\n"))
                    .map_err(VaultError::Io)?;
                key
            }
        };
        let sealed = seal_auto(&credential.clone().with_auto(Some(rule)), &key);
        set_stored_auto(&mut all[index], Some(sealed));
        super::file::save_vault(data_dir, &all)?;
        Ok(true)
    })
}

/// Whether Kou may use it with the vault locked.
pub fn opens_alone(data_dir: &Path, stored: &StoredCredential) -> bool {
    read_auto_key(data_dir).is_some_and(|key| open_auto(stored, &key).is_some())
}

/// Every credential open, for the person's own screens.
pub fn open_vault(data_dir: &Path) -> Result<Vec<Credential>, VaultError> {
    let _ = resolve_key(data_dir)?;
    let stored = load_vault(data_dir)?;
    stored.iter().map(|item| open_any(data_dir, item)).collect()
}

pub fn update_credential(
    data_dir: &Path,
    id: &str,
    credential: NewCredential,
) -> Result<Option<CredentialSummary>, VaultError> {
    update_credential_with(data_dir, id, |_| Ok(credential))
}

/// Replaces what one credential holds and keeps its rule; None when it is not there.
pub fn update_credential_with(
    data_dir: &Path,
    id: &str,
    change: impl FnOnce(&Credential) -> Result<NewCredential, VaultError>,
) -> Result<Option<CredentialSummary>, VaultError> {
    let target = id.trim();
    with_vault_lock(|| {
        let (key, _) = resolve_key(data_dir)?;
        let mut stored = load_vault(data_dir)?;
        let Some(index) = stored.iter().position(|item| item.id() == target) else {
            return Ok(None);
        };
        let current = open_any(data_dir, &stored[index])?;
        let next = change(&current)?;
        let summary = CredentialSummary {
            id: stored[index].id().to_owned(),
            title: next.title().to_owned(),
            kind: next.kind().to_owned(),
        };
        let mut full = next.with_id(stored[index].id().to_owned());
        let auto = current.auto().cloned();
        match &mut full {
            Credential::Login { notes, .. } | Credential::Card { notes, .. } => {
                *notes = current.notes().cloned();
            }
        }
        full = full.with_auto(auto.clone());
        let mut sealed = seal_credential(&full, &key);
        if auto.is_some()
            && let Some(auto_key) = read_auto_key(data_dir)
        {
            set_stored_auto(&mut sealed, Some(seal_auto(&full, &auto_key)));
        }
        stored[index] = sealed;
        super::file::save_vault(data_dir, &stored)?;
        Ok(Some(summary))
    })
}

pub fn remove_credential(data_dir: &Path, id: &str) -> Result<bool, VaultError> {
    let target = id.trim();
    with_vault_lock(|| {
        let (_key, _) = resolve_key(data_dir)?;
        let stored = load_vault(data_dir)?;
        let before = stored.len();
        let kept: Vec<StoredCredential> = stored
            .into_iter()
            .filter(|item| item.id() != target)
            .collect();
        if kept.len() == before {
            return Ok(false);
        }
        super::file::save_vault(data_dir, &kept)?;
        Ok(true)
    })
}

pub fn list_credentials(data_dir: &Path) -> Result<Vec<CredentialSummary>, VaultError> {
    Ok(load_vault(data_dir)?.iter().map(summary).collect())
}

pub fn logins_for_site(data_dir: &Path, site: &str) -> Result<BTreeSet<String>, VaultError> {
    if site.is_empty() {
        return Ok(BTreeSet::new());
    }
    let (key, legacy) = resolve_key(data_dir)?;
    let stored = load_vault(data_dir)?;
    let mut ids = BTreeSet::new();
    for item in &stored {
        let StoredCredential::Login { id, .. } = item else {
            continue;
        };
        let Credential::Login { domain, .. } = open_credential(item, &key, legacy)? else {
            continue;
        };
        if extract_base_domain(&domain) == site {
            ids.insert(id.clone());
        }
    }
    Ok(ids)
}

/// Decrypts one credential. Only flows that need the plaintext call this directly.
pub fn get_credential(data_dir: &Path, id: &str) -> Result<Option<Credential>, VaultError> {
    let target = id.trim();
    with_vault_lock(|| {
        let stored = load_vault(data_dir)?;
        match stored.iter().find(|item| item.id() == target) {
            Some(item) => Ok(Some(open_any(data_dir, item)?)),
            None => Ok(None),
        }
    })
}
