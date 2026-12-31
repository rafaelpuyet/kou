use std::fs;
use std::path::Path;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use rand::Rng;
use serde::Serialize;

use super::atomic::write_private_atomic;
use super::auto_crypto::{last_digits, reseal_credential};
use super::crypto::{
    Credential, PIN_MAGIC, PIN_VERIFIER_AAD, SALT_BYTES, SCRYPT_PARAMS, ScryptParams,
    StoredCredential, VaultError, derive_pin_key_with, open_credential, seal_credential, seal_raw,
    vault_key_configured_from_env, vault_key_from_env,
};
use super::file::{load_vault, read_text_optional, recover_vault_backup, save_vault};
use super::lockout::{
    LockoutState, PinRecord, assert_pin_format, load_pin, read_lockout, read_pepper,
    verify_pin_locked_with, write_lockout, write_pepper, write_pin,
};
use super::paths::{backup_file, pepper_file, vault_file};
use super::state::{now_ms, set_unlocked_key, unlocked_key, with_vault_lock};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    pub has_pin: bool,
    pub unlocked: bool,
    pub locked: bool,
    pub legacy: bool,
    pub lockout_until: Option<u64>,
    pub retry_after_seconds: u64,
}

pub fn vault_status(data_dir: &Path) -> Result<VaultStatus, VaultError> {
    vault_status_at(data_dir, now_ms())
}

pub fn vault_status_at(data_dir: &Path, now: u64) -> Result<VaultStatus, VaultError> {
    let has_pin = load_pin(data_dir)?.is_some();
    let key_configured = vault_key_configured_from_env();
    let unlocked = if has_pin {
        unlocked_key(data_dir).is_some()
    } else {
        key_configured
    };
    let mut until = None;
    if let Ok(lockout) = read_lockout(data_dir)
        && lockout.locked_until > now
    {
        until = Some(lockout.locked_until);
    }
    let retry_after_seconds = until.map_or(0, |until| {
        let remaining = until.saturating_sub(now);
        remaining.div_ceil(1_000).max(1)
    });
    Ok(VaultStatus {
        has_pin,
        unlocked,
        locked: has_pin && !unlocked,
        legacy: !has_pin && key_configured,
        lockout_until: until,
        retry_after_seconds,
    })
}

pub fn unlock_vault(data_dir: &Path, pin: &str) -> Result<VaultStatus, VaultError> {
    unlock_vault_at(data_dir, pin, now_ms())
}

pub fn unlock_vault_at(data_dir: &Path, pin: &str, now: u64) -> Result<VaultStatus, VaultError> {
    unlock_vault_at_with_params(data_dir, pin, now, &SCRYPT_PARAMS)
}

pub fn unlock_vault_with_params(
    data_dir: &Path,
    pin: &str,
    params: &ScryptParams,
) -> Result<VaultStatus, VaultError> {
    unlock_vault_at_with_params(data_dir, pin, now_ms(), params)
}

pub fn unlock_vault_at_with_params(
    data_dir: &Path,
    pin: &str,
    now: u64,
    params: &ScryptParams,
) -> Result<VaultStatus, VaultError> {
    assert_pin_format(pin)?;
    with_vault_lock(|| {
        let verified = verify_pin_locked_with(data_dir, pin, now, params)?;
        recover_vault_backup(data_dir, &verified.key, false);
        add_last_digits(data_dir, &verified.key);
        write_lockout(data_dir, LockoutState::default())?;
        set_unlocked_key(data_dir, &verified.key);
        vault_status_at(data_dir, now)
    })
}

/// Cards saved by an earlier version get their last digits. A failure leaves the vault as it
/// was and does not keep it closed.
fn add_last_digits(data_dir: &Path, key: &[u8; 32]) {
    let result = (|| -> Result<(), VaultError> {
        let stored = load_vault(data_dir)?;
        if !stored
            .iter()
            .any(|item| matches!(item, StoredCredential::Card { last4: None, .. }))
        {
            return Ok(());
        }
        let mut next = Vec::with_capacity(stored.len());
        for item in &stored {
            if matches!(item, StoredCredential::Card { last4: None, .. })
                && let Credential::Card { number, .. } = open_credential(item, key, false)?
            {
                let mut updated = item.clone();
                if let StoredCredential::Card { last4, .. } = &mut updated {
                    *last4 = Some(last_digits(&number));
                }
                next.push(updated);
                continue;
            }
            next.push(item.clone());
        }
        let raw = fs::read_to_string(vault_file(data_dir)).unwrap_or_default();
        write_private_atomic(&backup_file(data_dir), &raw).map_err(VaultError::Io)?;
        save_vault(data_dir, &next)?;
        let _ = fs::remove_file(backup_file(data_dir));
        Ok(())
    })();
    if let Err(error) = result {
        crate::log_warn!("[vault] could not add the last digits of the cards: {error}");
    }
}

pub fn create_pin(data_dir: &Path, pin: &str) -> Result<VaultStatus, VaultError> {
    create_pin_with_params(data_dir, pin, &SCRYPT_PARAMS)
}

pub fn create_pin_with_params(
    data_dir: &Path,
    pin: &str,
    params: &ScryptParams,
) -> Result<VaultStatus, VaultError> {
    assert_pin_format(pin)?;
    with_vault_lock(|| {
        if load_pin(data_dir)?.is_some() {
            return Err(VaultError::PinAlreadySet);
        }
        let path = vault_file(data_dir);
        if vault_key_configured_from_env()
            && let Ok(key) = vault_key_from_env()
        {
            recover_vault_backup(data_dir, &key, true);
        }
        let legacy_raw = read_text_optional(&path)?;
        let mut plain: Vec<Credential> = Vec::new();
        if legacy_raw.is_some() {
            let stored = load_vault(data_dir)?;
            if !stored.is_empty() {
                let legacy_key = vault_key_from_env().map_err(|_| VaultError::LegacyKeyRequired)?;
                plain = stored
                    .iter()
                    .map(|item| open_credential(item, &legacy_key, true))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| VaultError::LegacyKeyInvalid)?;
            }
        }
        let (pepper, pepper_created) = match read_pepper(data_dir)? {
            Some(pepper) => (pepper, false),
            None => {
                let mut pepper = [0u8; 32];
                rand::rng().fill(&mut pepper);
                write_pepper(data_dir, &pepper)?;
                (pepper, true)
            }
        };
        let mut salt = [0u8; SALT_BYTES];
        rand::rng().fill(&mut salt);
        let key = derive_pin_key_with(pin, &salt, &pepper, params)?;
        let record = PinRecord {
            version: 1,
            salt: STANDARD.encode(salt),
            verifier: seal_raw(&key, PIN_MAGIC, Some(PIN_VERIFIER_AAD)),
        };
        let backup = backup_file(data_dir);
        let mut backup_written = false;
        let mut credentials_written = false;
        let mut pin_written = false;
        let outcome = (|| -> Result<(), VaultError> {
            if let Some(raw) = &legacy_raw {
                write_private_atomic(&backup, raw).map_err(VaultError::Io)?;
                backup_written = true;
            }
            if legacy_raw.is_some() {
                let sealed: Vec<StoredCredential> = plain
                    .iter()
                    .map(|credential| seal_credential(credential, &key))
                    .collect();
                save_vault(data_dir, &sealed)?;
                credentials_written = true;
            }
            write_pin(data_dir, &record)?;
            pin_written = true;
            Ok(())
        })();
        if let Err(error) = outcome {
            if pin_written {
                let _ = fs::remove_file(super::paths::pin_file(data_dir));
            }
            if credentials_written {
                if backup_written {
                    let restored = fs::read_to_string(&backup)
                        .map(Some)
                        .unwrap_or_else(|_| legacy_raw.clone());
                    let restored = restored.unwrap_or_else(|| "[]\n".to_owned());
                    let _ = write_private_atomic(&path, &restored);
                } else if legacy_raw.is_none() {
                    let _ = fs::remove_file(&path);
                }
            }
            if backup_written {
                let _ = fs::remove_file(&backup);
            }
            if pepper_created {
                let _ = fs::remove_file(pepper_file(data_dir));
            }
            return Err(error);
        }
        if backup_written {
            let _ = fs::remove_file(&backup);
        }
        write_lockout(data_dir, LockoutState::default())?;
        set_unlocked_key(data_dir, &key);
        vault_status(data_dir)
    })
}

pub fn change_pin(
    data_dir: &Path,
    current_pin: &str,
    new_pin: &str,
) -> Result<VaultStatus, VaultError> {
    change_pin_at(data_dir, current_pin, new_pin, now_ms())
}

pub fn change_pin_at(
    data_dir: &Path,
    current_pin: &str,
    new_pin: &str,
    now: u64,
) -> Result<VaultStatus, VaultError> {
    change_pin_at_with_params(data_dir, current_pin, new_pin, now, &SCRYPT_PARAMS)
}

pub fn change_pin_with_params(
    data_dir: &Path,
    current_pin: &str,
    new_pin: &str,
    params: &ScryptParams,
) -> Result<VaultStatus, VaultError> {
    change_pin_at_with_params(data_dir, current_pin, new_pin, now_ms(), params)
}

pub fn change_pin_at_with_params(
    data_dir: &Path,
    current_pin: &str,
    new_pin: &str,
    now: u64,
    params: &ScryptParams,
) -> Result<VaultStatus, VaultError> {
    assert_pin_format(current_pin)?;
    assert_pin_format(new_pin)?;
    with_vault_lock(|| {
        let verified = verify_pin_locked_with(data_dir, current_pin, now, params)?;
        recover_vault_backup(data_dir, &verified.key, false);
        if load_pin(data_dir)?.is_none() {
            return Err(VaultError::PinNotSet);
        }
        let pepper = read_pepper(data_dir)?
            .ok_or_else(|| VaultError::VaultCorrupt("vault is missing its key material".into()))?;
        let stored = load_vault(data_dir)?;
        let mut salt = [0u8; SALT_BYTES];
        rand::rng().fill(&mut salt);
        let new_key = derive_pin_key_with(new_pin, &salt, &pepper, params)?;
        let resealed: Vec<StoredCredential> = stored
            .iter()
            .map(|item| reseal_credential(item, &verified.key, &new_key, false))
            .collect::<Result<Vec<_>, _>>()?;
        let record = PinRecord {
            version: 1,
            salt: STANDARD.encode(salt),
            verifier: seal_raw(&new_key, PIN_MAGIC, Some(PIN_VERIFIER_AAD)),
        };
        let path = vault_file(data_dir);
        let original_raw = read_text_optional(&path)?;
        let backup = backup_file(data_dir);
        let mut backup_written = false;
        let mut credentials_written = false;
        let outcome = (|| -> Result<(), VaultError> {
            if let Some(raw) = &original_raw {
                write_private_atomic(&backup, raw).map_err(VaultError::Io)?;
                backup_written = true;
                save_vault(data_dir, &resealed)?;
                credentials_written = true;
            } else if !resealed.is_empty() {
                save_vault(data_dir, &resealed)?;
                credentials_written = true;
            }
            write_pin(data_dir, &record)?;
            Ok(())
        })();
        if let Err(error) = outcome {
            if credentials_written {
                if backup_written {
                    let restored = fs::read_to_string(&backup)
                        .unwrap_or_else(|_| original_raw.clone().unwrap_or_default());
                    if !restored.is_empty() {
                        let _ = write_private_atomic(&path, &restored);
                    }
                } else {
                    let _ = fs::remove_file(&path);
                }
            }
            if backup_written {
                let _ = fs::remove_file(&backup);
            }
            return Err(error);
        }
        if backup_written {
            let _ = fs::remove_file(&backup);
        }
        write_lockout(data_dir, LockoutState::default())?;
        set_unlocked_key(data_dir, &new_key);
        vault_status(data_dir)
    })
}
