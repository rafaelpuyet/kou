use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::atomic::write_private_atomic;
use super::crypto::{
    EncryptedField, PEPPER_BYTES, PIN_MAGIC, PIN_VERIFIER_AAD, SALT_BYTES, SCRYPT_PARAMS,
    ScryptParams, VaultError, derive_pin_key_with, is_pin, open_raw,
};
use super::file::read_text_optional;
use super::paths::{lockout_file, pepper_file, pin_file};

const LOCKOUT_THRESHOLD: u64 = 5;
const LOCKOUT_DELAYS_MS: [u64; 5] = [5_000, 30_000, 300_000, 1_800_000, 3_600_000];
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PinRecord {
    pub version: u32,
    pub salt: String,
    pub verifier: EncryptedField,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadedPin {
    pub record: PinRecord,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockoutState {
    pub failures: u64,
    pub locked_until: u64,
}

pub struct VerifiedPin {
    pub key: [u8; 32],
}

fn unreadable(path: &Path, source: std::io::Error) -> VaultError {
    VaultError::Unreadable {
        path: path.to_path_buf(),
        source,
    }
}

fn is_encrypted_field(value: &Value) -> bool {
    value.as_object().is_some_and(|object| {
        object.get("iv").is_some_and(Value::is_string)
            && object.get("data").is_some_and(Value::is_string)
    })
}

pub fn load_pin(data_dir: &Path) -> Result<Option<LoadedPin>, VaultError> {
    let path = pin_file(data_dir);
    let info = match fs::metadata(&path) {
        Ok(info) => info,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(unreadable(&path, error)),
    };
    if !info.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path).map_err(|error| unreadable(&path, error))?;
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|_| VaultError::Corrupted("invalid PIN metadata".into()))?;
    let Some(object) = parsed.as_object() else {
        return Err(VaultError::Corrupted("invalid PIN metadata".into()));
    };
    let version = object.get("version").and_then(Value::as_u64);
    let salt = object.get("salt").and_then(Value::as_str);
    let verifier = object.get("verifier");
    if version != Some(1) || salt.is_none() || !verifier.is_some_and(is_encrypted_field) {
        return Err(VaultError::Corrupted("invalid PIN metadata".into()));
    }
    let verifier = serde_json::from_value::<EncryptedField>(verifier.unwrap().clone())
        .map_err(|_| VaultError::Corrupted("invalid PIN metadata".into()))?;
    Ok(Some(LoadedPin {
        record: PinRecord {
            version: 1,
            salt: salt.unwrap().to_owned(),
            verifier,
        },
    }))
}

pub fn write_pin(data_dir: &Path, record: &PinRecord) -> Result<(), VaultError> {
    let json = serde_json::to_string_pretty(record)
        .map_err(|error| VaultError::Corrupted(error.to_string()))?;
    write_private_atomic(&pin_file(data_dir), &format!("{json}\n")).map_err(VaultError::Io)
}

pub fn read_pepper(data_dir: &Path) -> Result<Option<[u8; PEPPER_BYTES]>, VaultError> {
    let Some(raw) = read_text_optional(&pepper_file(data_dir))? else {
        return Ok(None);
    };
    let decoded = STANDARD
        .decode(raw.trim())
        .map_err(|_| VaultError::Corrupted("invalid pepper".into()))?;
    let pepper: [u8; PEPPER_BYTES] = decoded
        .try_into()
        .map_err(|_| VaultError::Corrupted("invalid pepper".into()))?;
    Ok(Some(pepper))
}

pub fn write_pepper(data_dir: &Path, pepper: &[u8; PEPPER_BYTES]) -> Result<(), VaultError> {
    let contents = format!("{}\n", STANDARD.encode(pepper));
    write_private_atomic(&pepper_file(data_dir), &contents).map_err(VaultError::Io)
}

fn parse_lockout(raw: &str) -> Result<LockoutState, VaultError> {
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|_| VaultError::Corrupted("invalid lockout state".into()))?;
    let Some(object) = parsed.as_object() else {
        return Err(VaultError::Corrupted("invalid lockout state".into()));
    };
    let failures = object.get("failures").and_then(Value::as_u64);
    let locked_until = object.get("lockedUntil").and_then(Value::as_u64);
    let (Some(failures), Some(locked_until)) = (failures, locked_until) else {
        return Err(VaultError::Corrupted("invalid lockout state".into()));
    };
    if failures > MAX_SAFE_INTEGER {
        return Err(VaultError::Corrupted("invalid lockout state".into()));
    }
    Ok(LockoutState {
        failures,
        locked_until,
    })
}

pub fn read_lockout(data_dir: &Path) -> Result<LockoutState, VaultError> {
    let Some(raw) = read_text_optional(&lockout_file(data_dir))? else {
        return Ok(LockoutState::default());
    };
    parse_lockout(&raw)
}

pub fn write_lockout(data_dir: &Path, state: LockoutState) -> Result<(), VaultError> {
    let json =
        serde_json::to_string(&state).map_err(|error| VaultError::Corrupted(error.to_string()))?;
    write_private_atomic(&lockout_file(data_dir), &format!("{json}\n")).map_err(VaultError::Io)
}

fn lockout_delay_ms(failures: u64) -> u64 {
    if failures < LOCKOUT_THRESHOLD {
        return 0;
    }
    let index = (failures - LOCKOUT_THRESHOLD) as usize;
    LOCKOUT_DELAYS_MS[index.min(LOCKOUT_DELAYS_MS.len() - 1)]
}

fn locked_out_error(until: u64, now: u64) -> VaultError {
    let remaining = until.saturating_sub(now);
    let seconds = remaining.div_ceil(1_000).max(1);
    VaultError::LockedOut {
        retry_after_seconds: seconds,
        lockout_until: until,
    }
}

pub fn assert_pin_format(pin: &str) -> Result<(), VaultError> {
    if is_pin(pin) {
        Ok(())
    } else {
        Err(VaultError::InvalidPinFormat)
    }
}

/// Verifies a PIN under the lockout policy, persisting failures and delays on mismatch.
pub fn verify_pin_locked(data_dir: &Path, pin: &str, now: u64) -> Result<VerifiedPin, VaultError> {
    verify_pin_locked_with(data_dir, pin, now, &SCRYPT_PARAMS)
}

/// Same verification with explicit cost parameters, for fixed vectors and tests.
pub fn verify_pin_locked_with(
    data_dir: &Path,
    pin: &str,
    now: u64,
    params: &ScryptParams,
) -> Result<VerifiedPin, VaultError> {
    let Some(loaded) = load_pin(data_dir)? else {
        return Err(VaultError::PinNotSet);
    };
    let lockout = read_lockout(data_dir)?;
    if lockout.locked_until > now {
        return Err(locked_out_error(lockout.locked_until, now));
    }
    let Some(pepper) = read_pepper(data_dir)? else {
        return Err(VaultError::VaultCorrupt(
            "vault is missing its key material".into(),
        ));
    };
    let salt = STANDARD
        .decode(&loaded.record.salt)
        .map_err(|_| VaultError::VaultCorrupt("vault PIN metadata is invalid".into()))?;
    if salt.len() != SALT_BYTES {
        return Err(VaultError::VaultCorrupt(
            "vault PIN metadata is invalid".into(),
        ));
    }
    let key = derive_pin_key_with(pin, &salt, &pepper, params)?;
    let valid = open_raw(&key, &loaded.record.verifier, Some(PIN_VERIFIER_AAD))
        .is_ok_and(|plain| plain == PIN_MAGIC);
    if !valid {
        let failures = lockout.failures + 1;
        let delay = lockout_delay_ms(failures);
        let locked_until = if delay > 0 { now + delay } else { 0 };
        write_lockout(
            data_dir,
            LockoutState {
                failures,
                locked_until,
            },
        )?;
        if delay > 0 {
            return Err(locked_out_error(locked_until, now));
        }
        return Err(VaultError::WrongPin);
    }
    Ok(VerifiedPin { key })
}
