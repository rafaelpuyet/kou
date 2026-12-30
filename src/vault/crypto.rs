//! The encrypted vault: a credential goes in and comes back field by field, each field sealed
//! with AES-256-GCM and bound to its credential and field name through the additional data.
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use rand::Rng;
use serde::{Deserialize, Serialize};

use super::auto_crypto::last_digits;
pub use super::error::VaultError;

const IV_BYTES: usize = 12;
const TAG_BYTES: usize = 16;
const KEY_BYTES: usize = 32;

pub const PIN_MAGIC: &str = "kou-vault-pin-v1";
pub const PIN_VERIFIER_AAD: &str = "vault:pin-verifier";
pub const PEPPER_BYTES: usize = 32;
pub const SALT_BYTES: usize = 16;

/// High-cost scrypt: 128 * N * r = 128 MiB.
pub struct ScryptParams {
    pub n: u32,
    pub r: u32,
    pub p: u32,
}

pub const SCRYPT_PARAMS: ScryptParams = ScryptParams {
    n: 131_072,
    r: 8,
    p: 1,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncryptedField {
    /// 12 random bytes in lowercase hex.
    pub iv: String,
    /// Ciphertext followed by the 16-byte authentication tag, in lowercase hex.
    pub data: String,
}

/// Reads `KOU_VAULT_KEY` on every call so rotating the variable takes effect without a restart.
pub fn vault_key_from_env() -> Result<[u8; KEY_BYTES], VaultError> {
    let raw = std::env::var("KOU_VAULT_KEY").unwrap_or_default();
    vault_key(&raw)
}

pub fn vault_key_configured_from_env() -> bool {
    let raw = std::env::var("KOU_VAULT_KEY").unwrap_or_default();
    vault_key_configured(&raw)
}

pub fn vault_key(raw: &str) -> Result<[u8; KEY_BYTES], VaultError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(VaultError::KeyNotConfigured);
    }
    let bytes = hex_decode(trimmed).ok_or(VaultError::InvalidKey)?;
    bytes.try_into().map_err(|_| VaultError::InvalidKey)
}

pub fn vault_key_configured(raw: &str) -> bool {
    vault_key(raw).is_ok()
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&text[index..index + 2], 16).ok())
        .collect()
}

/// Seals `plain` with a fresh IV. The additional data authenticates where the field belongs.
pub fn seal_raw(key: &[u8; KEY_BYTES], plain: &str, aad: Option<&str>) -> EncryptedField {
    let mut iv = [0u8; IV_BYTES];
    rand::rng().fill(&mut iv);
    seal_raw_with_iv(key, &iv, plain, aad)
}

/// Seals with a caller-chosen IV. Only fixed vectors and tests use it; a repeated IV breaks GCM.
pub fn seal_raw_with_iv(
    key: &[u8; KEY_BYTES],
    iv: &[u8; IV_BYTES],
    plain: &str,
    aad: Option<&str>,
) -> EncryptedField {
    let cipher = Aes256Gcm::new_from_slice(key).expect("32-byte key");
    let payload = Payload {
        msg: plain.as_bytes(),
        aad: aad.map(str::as_bytes).unwrap_or(&[]),
    };
    let sealed = cipher
        .encrypt(Nonce::from_slice(iv), payload)
        .expect("sealing never fails for valid input");
    EncryptedField {
        iv: hex_encode(iv),
        data: hex_encode(&sealed),
    }
}

pub fn open_raw(
    key: &[u8; KEY_BYTES],
    field: &EncryptedField,
    aad: Option<&str>,
) -> Result<String, VaultError> {
    let blob = hex_decode(&field.data).ok_or(VaultError::AuthenticationFailed)?;
    let iv = hex_decode(&field.iv).ok_or(VaultError::AuthenticationFailed)?;
    if iv.len() != IV_BYTES {
        return Err(VaultError::AuthenticationFailed);
    }
    // Only the truncated case (fewer bytes than the tag) is rejected; exactly a tag is a valid
    // sealing of an empty string.
    if blob.len() < TAG_BYTES {
        return Err(VaultError::Truncated);
    }
    let cipher = Aes256Gcm::new_from_slice(key).expect("32-byte key");
    let payload = Payload {
        msg: &blob,
        aad: aad.map(str::as_bytes).unwrap_or(&[]),
    };
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), payload)
        .map_err(|_| VaultError::AuthenticationFailed)?;
    String::from_utf8(plain).map_err(|_| VaultError::AuthenticationFailed)
}

fn field_aad(id: &str, field: &str) -> String {
    format!("vault:{id}:{field}")
}

pub fn seal_field(key: &[u8; KEY_BYTES], id: &str, field: &str, plain: &str) -> EncryptedField {
    seal_raw(key, plain, Some(&field_aad(id, field)))
}

/// Opens a field bound to its credential. A sealing from before the binding existed is accepted
/// only when `allow_legacy` is set.
pub fn open_field(
    key: &[u8; KEY_BYTES],
    id: &str,
    field: &str,
    sealed: &EncryptedField,
    allow_legacy: bool,
) -> Result<String, VaultError> {
    match open_raw(key, sealed, Some(&field_aad(id, field))) {
        Ok(plain) => Ok(plain),
        Err(VaultError::Truncated) => Err(VaultError::Truncated),
        Err(_) if allow_legacy => {
            open_raw(key, sealed, None).map_err(|_| VaultError::AuthenticationFailed)
        }
        Err(_) => Err(VaultError::AuthenticationFailed),
    }
}

/// Derives the 32-byte key a PIN unlocks from: scrypt over `pin` with `salt || pepper`.
pub fn derive_pin_key(
    pin: &str,
    salt: &[u8],
    pepper: &[u8],
) -> Result<[u8; KEY_BYTES], VaultError> {
    derive_pin_key_with(pin, salt, pepper, &SCRYPT_PARAMS)
}

/// Same derivation with explicit cost parameters, for fixed vectors and tests.
pub fn derive_pin_key_with(
    pin: &str,
    salt: &[u8],
    pepper: &[u8],
    params: &ScryptParams,
) -> Result<[u8; KEY_BYTES], VaultError> {
    let mut salt_input = Vec::with_capacity(salt.len() + pepper.len());
    salt_input.extend_from_slice(salt);
    salt_input.extend_from_slice(pepper);
    let scrypt_params = scrypt::Params::new(
        params.n.trailing_zeros() as u8,
        params.r,
        params.p,
        KEY_BYTES,
    )
    .map_err(|_| VaultError::InvalidKey)?;
    let mut out = [0u8; KEY_BYTES];
    scrypt::scrypt(pin.as_bytes(), &salt_input, &scrypt_params, &mut out)
        .map_err(|_| VaultError::InvalidKey)?;
    Ok(out)
}

pub fn is_pin(value: &str) -> bool {
    value.len() == 6 && value.bytes().all(|byte| byte.is_ascii_digit())
}

/// A credential as the vault stores it: identifying fields in the clear, secrets sealed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum StoredCredential {
    Login {
        id: String,
        title: String,
        identifier: EncryptedField,
        domain: EncryptedField,
        password: EncryptedField,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        notes: Option<String>,
        /// A whole copy with its rule, sealed with the key that needs no PIN.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auto: Option<EncryptedField>,
    },
    Card {
        id: String,
        title: String,
        /// How the person tells their cards apart; missing until the vault opens once.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last4: Option<String>,
        number: EncryptedField,
        cvv: EncryptedField,
        month: EncryptedField,
        year: EncryptedField,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        domain: Option<EncryptedField>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        notes: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auto: Option<EncryptedField>,
    },
}

/// A credential in the clear: only alive while a flow needs it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Credential {
    Login {
        id: String,
        title: String,
        identifier: String,
        domain: String,
        password: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        notes: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auto: Option<super::types::AutoUse>,
    },
    Card {
        id: String,
        title: String,
        number: String,
        cvv: String,
        month: String,
        year: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        domain: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        notes: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auto: Option<super::types::AutoUse>,
    },
}

pub fn seal_credential(credential: &Credential, key: &[u8; KEY_BYTES]) -> StoredCredential {
    match credential {
        Credential::Login {
            id,
            title,
            identifier,
            domain,
            password,
            notes,
            ..
        } => StoredCredential::Login {
            id: id.clone(),
            title: title.clone(),
            identifier: seal_field(key, id, "identifier", identifier),
            domain: seal_field(key, id, "domain", domain),
            password: seal_field(key, id, "password", password),
            notes: notes.clone(),
            auto: None,
        },
        Credential::Card {
            id,
            title,
            number,
            cvv,
            month,
            year,
            domain,
            notes,
            ..
        } => StoredCredential::Card {
            id: id.clone(),
            title: title.clone(),
            last4: Some(last_digits(number)),
            number: seal_field(key, id, "number", number),
            cvv: seal_field(key, id, "cvv", cvv),
            month: seal_field(key, id, "month", month),
            year: seal_field(key, id, "year", year),
            domain: domain
                .as_ref()
                .map(|domain| seal_field(key, id, "domain", domain)),
            notes: notes.clone(),
            auto: None,
        },
    }
}

pub fn open_credential(
    stored: &StoredCredential,
    key: &[u8; KEY_BYTES],
    allow_legacy: bool,
) -> Result<Credential, VaultError> {
    match stored {
        StoredCredential::Login {
            id,
            title,
            identifier,
            domain,
            password,
            notes,
            ..
        } => Ok(Credential::Login {
            id: id.clone(),
            title: title.clone(),
            identifier: open_field(key, id, "identifier", identifier, allow_legacy)?,
            domain: open_field(key, id, "domain", domain, allow_legacy)?,
            password: open_field(key, id, "password", password, allow_legacy)?,
            notes: notes.clone(),
            auto: None,
        }),
        StoredCredential::Card {
            id,
            title,
            number,
            cvv,
            month,
            year,
            domain,
            notes,
            ..
        } => Ok(Credential::Card {
            id: id.clone(),
            title: title.clone(),
            number: open_field(key, id, "number", number, allow_legacy)?,
            cvv: open_field(key, id, "cvv", cvv, allow_legacy)?,
            month: open_field(key, id, "month", month, allow_legacy)?,
            year: open_field(key, id, "year", year, allow_legacy)?,
            domain: match domain {
                Some(domain) => Some(open_field(key, id, "domain", domain, allow_legacy)?),
                None => None,
            },
            notes: notes.clone(),
            auto: None,
        }),
    }
}
