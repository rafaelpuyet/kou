use std::path::PathBuf;

/// A vault outcome with a stable HTTP status and code, plus optional lockout details.
#[derive(Debug, thiserror::Error)]
pub enum VaultError {
    #[error("vault key not configured")]
    KeyNotConfigured,
    #[error("vault key must be 64 hex chars (32 bytes)")]
    InvalidKey,
    #[error("vault corrupted: credential entry is truncated")]
    Truncated,
    #[error("vault corrupted: credential authentication failed")]
    AuthenticationFailed,
    #[error("vault unreadable: {path}")]
    Unreadable {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("vault corrupted: {0}")]
    Corrupted(String),
    #[error("{0}")]
    Io(std::io::Error),
    #[error("PIN must be exactly 6 digits")]
    InvalidPinFormat,
    #[error("no PIN is set; create one in Settings")]
    PinNotSet,
    #[error("a PIN is already set; change it instead")]
    PinAlreadySet,
    #[error("the existing vault needs KOU_VAULT_KEY to migrate it to a PIN")]
    LegacyKeyRequired,
    #[error("the existing vault could not be decrypted with KOU_VAULT_KEY")]
    LegacyKeyInvalid,
    #[error("{0}")]
    VaultCorrupt(String),
    #[error("wrong PIN")]
    WrongPin,
    #[error("too many attempts; try again in {retry_after_seconds}s")]
    LockedOut {
        retry_after_seconds: u64,
        lockout_until: u64,
    },
    #[error("vault is locked — unlock it in Settings")]
    VaultLocked,
    #[error("vault locked — set a PIN in Settings")]
    VaultPinNotSet,
    #[error("enter the PIN to approve")]
    PinApprovalRequired,
    #[error("type must be login or card")]
    InvalidType,
    #[error("credential not found")]
    NotFound,
    #[error("{0}")]
    InvalidField(String),
}

impl VaultError {
    pub fn to_json(&self) -> serde_json::Value {
        let mut output = serde_json::json!({
            "error": self.to_string(),
            "code": self.code(),
        });
        if let Some(seconds) = self.retry_after_seconds() {
            output["retryAfterSeconds"] = serde_json::json!(seconds);
        }
        if let Some(until) = self.lockout_until() {
            output["lockoutUntil"] = serde_json::json!(until);
        }
        output
    }

    pub fn status(&self) -> u16 {
        match self {
            VaultError::InvalidPinFormat
            | VaultError::InvalidType
            | VaultError::InvalidField(_) => 400,
            VaultError::WrongPin => 403,
            VaultError::PinNotSet
            | VaultError::PinAlreadySet
            | VaultError::LegacyKeyRequired
            | VaultError::LegacyKeyInvalid => 409,
            VaultError::NotFound => 404,
            VaultError::VaultLocked
            | VaultError::VaultPinNotSet
            | VaultError::PinApprovalRequired => 423,
            VaultError::LockedOut { .. } => 429,
            _ => 500,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            VaultError::InvalidPinFormat => "invalid_pin_format",
            VaultError::InvalidType => "invalid_type",
            VaultError::InvalidField(_) => "invalid_field",
            VaultError::WrongPin => "wrong_pin",
            VaultError::PinNotSet => "pin_not_set",
            VaultError::PinAlreadySet => "pin_already_set",
            VaultError::LegacyKeyRequired => "legacy_key_required",
            VaultError::LegacyKeyInvalid => "legacy_key_invalid",
            VaultError::NotFound => "not_found",
            VaultError::VaultLocked | VaultError::PinApprovalRequired => "vault_locked",
            VaultError::VaultPinNotSet => "vault_pin_not_set",
            VaultError::LockedOut { .. } => "locked_out",
            _ => "vault_corrupt",
        }
    }

    pub fn retry_after_seconds(&self) -> Option<u64> {
        match self {
            VaultError::LockedOut {
                retry_after_seconds,
                ..
            } => Some(*retry_after_seconds),
            _ => None,
        }
    }

    pub fn lockout_until(&self) -> Option<u64> {
        match self {
            VaultError::LockedOut { lockout_until, .. } => Some(*lockout_until),
            _ => None,
        }
    }
}
