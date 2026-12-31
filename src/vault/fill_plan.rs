use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};

use super::classifier::FillKind;
use super::crypto::{Credential, VaultError};
use super::detector::DetectedField;

#[derive(Debug, thiserror::Error)]
pub enum VaultFillError {
    #[error(transparent)]
    Vault(#[from] VaultError),
    #[error("{0}")]
    Refused(String),
}

impl VaultFillError {
    pub fn code(&self) -> Option<&'static str> {
        match self {
            VaultFillError::Vault(error) => Some(error.code()),
            VaultFillError::Refused(_) => None,
        }
    }

    pub fn status(&self) -> Option<u16> {
        match self {
            VaultFillError::Vault(error) => Some(error.status()),
            VaultFillError::Refused(_) => None,
        }
    }
}

pub(super) fn wipe_string(value: &mut String) {
    if !value.is_empty() {
        // SAFETY: zero bytes are valid UTF-8 and the string is cleared right after.
        unsafe {
            value.as_bytes_mut().fill(0);
        }
        value.clear();
    }
}

pub(super) fn wipe_credential(credential: &mut Credential) {
    match credential {
        Credential::Login {
            identifier,
            domain,
            password,
            notes,
            ..
        } => {
            wipe_string(identifier);
            wipe_string(domain);
            wipe_string(password);
            if let Some(notes) = notes {
                wipe_string(notes);
            }
        }
        Credential::Card {
            number,
            cvv,
            month,
            year,
            domain,
            notes,
            ..
        } => {
            wipe_string(number);
            wipe_string(cvv);
            wipe_string(month);
            wipe_string(year);
            if let Some(domain) = domain {
                wipe_string(domain);
            }
            if let Some(notes) = notes {
                wipe_string(notes);
            }
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct SecretValue(String);

impl SecretValue {
    fn new(value: String) -> Self {
        SecretValue(value)
    }

    fn expose(&self) -> &str {
        &self.0
    }

    fn clear(&mut self) {
        wipe_string(&mut self.0);
    }
}

impl Drop for SecretValue {
    fn drop(&mut self) {
        self.clear();
    }
}

impl std::fmt::Debug for SecretValue {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("\"[redacted]\"")
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct PlannedField {
    pub frame: usize,
    pub field: DetectedField,
    value: SecretValue,
}

impl PlannedField {
    pub(super) fn new(frame: usize, field: DetectedField, value: String) -> Self {
        PlannedField {
            frame,
            field,
            value: SecretValue::new(value),
        }
    }

    pub fn value(&self) -> &str {
        self.value.expose()
    }
}

impl std::fmt::Debug for PlannedField {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PlannedField")
            .field("frame", &self.frame)
            .field("field", &self.field)
            .field("value", &"[redacted]")
            .finish()
    }
}

/// What the approval sees: identity and receiver only, never a value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FillApprovalShown {
    pub title: String,
    pub site: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receiver: Option<String>,
}

/// The credential is already decrypted only in this plan. Values clear on drop or `clear()`.
pub struct VaultFillPlan {
    credential_id: String,
    title: String,
    kind: FillKind,
    site: String,
    receiver: Option<String>,
    targets: Vec<PlannedField>,
}

impl VaultFillPlan {
    pub(super) fn new(
        credential_id: String,
        title: String,
        kind: FillKind,
        site: String,
        receiver: Option<String>,
        targets: Vec<PlannedField>,
    ) -> Self {
        VaultFillPlan {
            credential_id,
            title,
            kind,
            site,
            receiver,
            targets,
        }
    }

    pub fn credential_id(&self) -> &str {
        &self.credential_id
    }

    pub fn title(&self) -> &str {
        &self.title
    }

    pub fn kind(&self) -> FillKind {
        self.kind
    }

    pub fn site(&self) -> &str {
        &self.site
    }

    pub fn receiver(&self) -> Option<&str> {
        self.receiver.as_deref()
    }

    pub fn targets(&self) -> &[PlannedField] {
        &self.targets
    }

    pub fn shown(&self) -> FillApprovalShown {
        FillApprovalShown {
            title: self.title.clone(),
            site: self.site.clone(),
            receiver: self.receiver.clone(),
        }
    }

    /// Overwrites and empties every planned value. Drop calls it too.
    pub fn clear(&mut self) {
        for target in &mut self.targets {
            target.value.clear();
        }
    }
}

impl Drop for VaultFillPlan {
    fn drop(&mut self) {
        self.clear();
    }
}

impl std::fmt::Debug for VaultFillPlan {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("VaultFillPlan")
            .field("credential_id", &self.credential_id)
            .field("title", &self.title)
            .field("kind", &self.kind)
            .field("site", &self.site)
            .field("receiver", &self.receiver)
            .field("targets", &self.targets)
            .finish()
    }
}

/// Injected approval gate between locating the fields and typing anything.
pub trait FillApprover: Send + Sync {
    fn approve<'a>(
        &'a self,
        shown: &'a FillApprovalShown,
    ) -> BoxFuture<'a, Result<bool, VaultError>>;
}

impl<F> FillApprover for F
where
    F: for<'a> Fn(&'a FillApprovalShown) -> BoxFuture<'a, Result<bool, VaultError>> + Send + Sync,
{
    fn approve<'a>(
        &'a self,
        shown: &'a FillApprovalShown,
    ) -> BoxFuture<'a, Result<bool, VaultError>> {
        (self)(shown)
    }
}
