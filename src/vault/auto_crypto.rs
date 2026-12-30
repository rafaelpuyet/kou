//! Sealed copies of what may be used without the PIN, and card identity digits.
use super::crypto::{
    Credential, EncryptedField, StoredCredential, VaultError, open_credential, open_field,
    seal_credential, seal_field,
};

pub fn last_digits(number: &str) -> String {
    let digits: String = number.chars().filter(char::is_ascii_digit).collect();
    let skip = digits.len().saturating_sub(4);
    digits[skip..].to_owned()
}

/// A whole copy, for the key that needs no PIN: the rule travels with what it opens.
pub fn seal_auto(credential: &Credential, auto_key: &[u8; 32]) -> EncryptedField {
    let plain = serde_json::to_string(credential).unwrap_or_else(|_| "{}".to_owned());
    seal_field(auto_key, credential.id(), "auto", &plain)
}

/// Null when it is not the copy of this credential: it asks again.
pub fn open_auto(stored: &StoredCredential, auto_key: &[u8; 32]) -> Option<Credential> {
    let auto = match stored {
        StoredCredential::Login { auto, .. } | StoredCredential::Card { auto, .. } => {
            auto.as_ref()?
        }
    };
    let plain = open_field(auto_key, stored.id(), "auto", auto, false).ok()?;
    let credential: Credential = serde_json::from_str(&plain).ok()?;
    (credential.kind() == stored.kind()).then_some(credential)
}

/// The same credential under another key. What is used without asking has a key of its own and
/// stays as it is.
pub fn reseal_credential(
    stored: &StoredCredential,
    from: &[u8; 32],
    to: &[u8; 32],
    allow_legacy: bool,
) -> Result<StoredCredential, VaultError> {
    let opened = open_credential(stored, from, allow_legacy)?;
    let mut sealed = seal_credential(&opened, to);
    let auto = match stored {
        StoredCredential::Login { auto, .. } | StoredCredential::Card { auto, .. } => auto.clone(),
    };
    match &mut sealed {
        StoredCredential::Login { auto: slot, .. } | StoredCredential::Card { auto: slot, .. } => {
            *slot = auto;
        }
    }
    Ok(sealed)
}
