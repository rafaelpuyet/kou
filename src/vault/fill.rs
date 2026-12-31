//! Fill orchestration: decrypts a credential only in memory, validates its site, turns the
//! current page snapshot into a plan with formatted values, and executes it through the injected
//! browser filler while clearing every plaintext buffer on the way out.
//!
//! Wiring for the `vault` tool (`action=fill`, outside this module):
//! 1. Implement `BrowserFiller` over the run's page. `snapshot()` builds a `PageSnapshot` from
//!    `frame_urls()` and one script per frame returning `RawField` facts (`shown` from
//!    `inspectField`, `sends` with resolved form/formaction targets, `form` index per frame).
//!    `fill_field()` maps to the browser's type-into-field routine; `protect()` calls
//!    `session.register_protection` with the plan's targets and values before typing.
//! 2. Call `fill_credential(data_dir, credential_id, site, &browser, classify, Some(&approver))`.
//!    `FillApprover::approve` invokes the existing gate with `FillApprovalShown` (title, site
//!    and receiver only) and returns false when denied; the tool can also use `prepare_fill`
//!    before the gate and `execute_fill` inside it. If the vault is locked, the pre-approval
//!    locate uses the stored type and the approver may unlock before returning true.
//! 3. Serialize `VaultFillOutcome` for `{status, filled, missing, note}` or `{error, missing?}`;
//!    map `VaultFillError::Vault` to the existing `{error, code}` shape and `Refused` to
//!    `{error}`. `FieldClassifier` is optional: any `Err`/`None` falls back to the heuristics.
use std::path::Path;

use super::classifier::{FieldClassifier, FillKind};
use super::crypto::{Credential, StoredCredential, VaultError};
use super::file::load_vault;
use super::fill_plan::wipe_credential;
pub use super::fill_plan::{
    FillApprovalShown, FillApprover, PlannedField, VaultFillError, VaultFillPlan,
};
use super::inject::{BrowserFiller, VaultFillOutcome, execute_fill, value_for_field};
use super::locate::{FieldTarget, PageSnapshot, locate_fields};
use super::store::{VaultAccess, get_credential, require_vault_unlocked, vault_access};
use super::validate::extract_base_domain;

fn stored_identity(item: &StoredCredential) -> (FillKind, String) {
    match item {
        StoredCredential::Login { title, .. } => (FillKind::Login, title.clone()),
        StoredCredential::Card { title, .. } => (FillKind::Card, title.clone()),
    }
}

fn credential_kind(credential: &Credential) -> FillKind {
    match credential {
        Credential::Login { .. } => FillKind::Login,
        Credential::Card { .. } => FillKind::Card,
    }
}

fn domain_mismatch(site: &str, credential: &Credential) -> Option<String> {
    let Credential::Login { domain, .. } = credential else {
        return None;
    };
    let allowed = extract_base_domain(domain);
    if allowed.is_empty() {
        return Some("credential has no authorized domain; remove it and add it again".to_owned());
    }
    (site != allowed).then(|| format!("domain mismatch: credential is not authorized for {site}"))
}

fn resolve_credential(
    data_dir: &Path,
    id: &str,
    site: &str,
    kind: FillKind,
) -> Result<Credential, VaultFillError> {
    let mut credential = get_credential(data_dir, id)?
        .ok_or_else(|| VaultFillError::Refused(format!("credential not found: {id}")))?;
    if credential_kind(&credential) != kind {
        wipe_credential(&mut credential);
        return Err(VaultFillError::Refused(format!(
            "credential not found: {id}"
        )));
    }
    if let Some(message) = domain_mismatch(site, &credential) {
        wipe_credential(&mut credential);
        return Err(VaultFillError::Refused(message));
    }
    Ok(credential)
}

pub fn plan_for_credential(
    credential_id: &str,
    title: &str,
    kind: FillKind,
    site: &str,
    receiver: Option<String>,
    targets: Vec<FieldTarget>,
    credential: &Credential,
) -> VaultFillPlan {
    build_plan(
        credential_id,
        title,
        kind,
        site,
        receiver,
        targets,
        credential,
    )
}

fn build_plan(
    credential_id: &str,
    title: &str,
    kind: FillKind,
    site: &str,
    receiver: Option<String>,
    targets: Vec<FieldTarget>,
    credential: &Credential,
) -> VaultFillPlan {
    let planned = targets
        .into_iter()
        .map(|target| {
            let value = value_for_field(credential, &target.field).unwrap_or_default();
            PlannedField::new(target.frame, target.field, value)
        })
        .collect();
    VaultFillPlan::new(
        credential_id.to_owned(),
        title.to_owned(),
        kind,
        site.to_owned(),
        receiver,
        planned,
    )
}

/// Builds the fill plan from a snapshot. The vault must be unlocked and the credential authorized
/// for the site; nothing is typed here.
pub async fn prepare_fill(
    data_dir: &Path,
    credential_id: &str,
    site: &str,
    snapshot: &PageSnapshot,
    classify: Option<&dyn FieldClassifier>,
) -> Result<VaultFillPlan, VaultFillError> {
    let id = credential_id.trim();
    if id.is_empty() {
        return Err(VaultFillError::Refused(
            "vault 'fill' requires credentialId".to_owned(),
        ));
    }
    require_vault_unlocked(data_dir)?;
    let stored = load_vault(data_dir)?;
    let Some(item) = stored.iter().find(|item| item.id() == id) else {
        return Err(VaultFillError::Refused(format!(
            "credential not found: {id}"
        )));
    };
    let (kind, title) = stored_identity(item);
    let site = extract_base_domain(site);
    if site.is_empty() {
        return Err(VaultFillError::Refused(
            "no site is open: open the sign-in or payment page with browser, then call fill"
                .to_owned(),
        ));
    }
    let mut credential = resolve_credential(data_dir, id, &site, kind)?;
    let located = match locate_fields(snapshot, kind, &site, classify).await {
        Ok(located) => located,
        Err(message) => {
            wipe_credential(&mut credential);
            return Err(VaultFillError::Refused(message));
        }
    };
    let plan = build_plan(
        id,
        &title,
        kind,
        &site,
        located.receiver,
        located.targets,
        &credential,
    );
    wipe_credential(&mut credential);
    Ok(plan)
}

/// Prepares and applies a fill. Without an approver the vault must already be unlocked; with one,
/// the approval sits between the first locate and the final re-check, like the interactive flow.
pub async fn fill_credential(
    data_dir: &Path,
    credential_id: &str,
    site: &str,
    browser: &dyn BrowserFiller,
    classify: Option<&dyn FieldClassifier>,
    approver: Option<&dyn FillApprover>,
) -> Result<VaultFillOutcome, VaultFillError> {
    let Some(approver) = approver else {
        let snapshot = match browser.snapshot().await {
            Ok(snapshot) => snapshot,
            Err(error) => return Ok(VaultFillOutcome::error(error)),
        };
        return match prepare_fill(data_dir, credential_id, site, &snapshot, classify).await {
            Ok(plan) => Ok(execute_fill(plan, browser).await),
            Err(VaultFillError::Refused(message)) => Ok(VaultFillOutcome::error(message)),
            Err(error) => Err(error),
        };
    };
    fill_with_approval(data_dir, credential_id, site, browser, classify, approver).await
}

async fn fill_with_approval(
    data_dir: &Path,
    credential_id: &str,
    site: &str,
    browser: &dyn BrowserFiller,
    classify: Option<&dyn FieldClassifier>,
    approver: &dyn FillApprover,
) -> Result<VaultFillOutcome, VaultFillError> {
    let id = credential_id.trim();
    if id.is_empty() {
        return Ok(VaultFillOutcome::error(
            "vault 'fill' requires credentialId",
        ));
    }
    let access = vault_access(data_dir)?;
    if matches!(&access, VaultAccess::Unconfigured { .. }) {
        return Err(VaultFillError::Vault(VaultError::VaultPinNotSet));
    }
    let stored = load_vault(data_dir)?;
    let Some(item) = stored.iter().find(|item| item.id() == id) else {
        return Ok(VaultFillOutcome::error(format!(
            "credential not found: {id}"
        )));
    };
    let (kind, title) = stored_identity(item);
    let site = extract_base_domain(site);
    if site.is_empty() {
        return Ok(VaultFillOutcome::error(
            "no site is open: open the sign-in or payment page with browser, then call fill",
        ));
    }
    let locked = matches!(&access, VaultAccess::Locked { .. });
    if !locked {
        let mut early = match resolve_credential(data_dir, id, &site, kind) {
            Ok(credential) => credential,
            Err(VaultFillError::Refused(message)) => return Ok(VaultFillOutcome::error(message)),
            Err(error) => return Err(error),
        };
        wipe_credential(&mut early);
    }
    let snapshot = match browser.snapshot().await {
        Ok(snapshot) => snapshot,
        Err(error) => return Ok(VaultFillOutcome::error(error)),
    };
    let preview = match locate_fields(&snapshot, kind, &site, classify).await {
        Ok(located) => located,
        Err(message) => return Ok(VaultFillOutcome::error(message)),
    };
    let shown = FillApprovalShown {
        title: title.clone(),
        site: site.clone(),
        receiver: preview.receiver.clone(),
    };
    match approver.approve(&shown).await {
        Ok(true) => {}
        Ok(false) => return Ok(VaultFillOutcome::error("fill was not approved")),
        Err(error) => return Err(error.into()),
    }
    require_vault_unlocked(data_dir)?;
    let snapshot = match browser.snapshot().await {
        Ok(snapshot) => snapshot,
        Err(error) => return Ok(VaultFillOutcome::error(error)),
    };
    if extract_base_domain(&snapshot.url()) != site {
        return Ok(VaultFillOutcome::error(format!(
            "the page left {site} while the person was approving; open it again and call fill"
        )));
    }
    let mut credential = match resolve_credential(data_dir, id, &site, kind) {
        Ok(credential) => credential,
        Err(VaultFillError::Refused(message)) => return Ok(VaultFillOutcome::error(message)),
        Err(error) => return Err(error),
    };
    let now = match locate_fields(&snapshot, kind, &site, classify).await {
        Ok(located) => located,
        Err(message) => {
            wipe_credential(&mut credential);
            return Ok(VaultFillOutcome::error(message));
        }
    };
    if now.receiver != preview.receiver {
        wipe_credential(&mut credential);
        let to = now.receiver.as_deref().unwrap_or(&site);
        let from = preview.receiver.as_deref().unwrap_or(&site);
        return Ok(VaultFillOutcome::error(format!(
            "the card would now go to {to}, not to {from} as approved; call fill again"
        )));
    }
    if extract_base_domain(&snapshot.url()) != site {
        wipe_credential(&mut credential);
        return Ok(VaultFillOutcome::error(format!(
            "the page left {site}; open it again and call fill"
        )));
    }
    let plan = build_plan(
        id,
        &title,
        kind,
        &site,
        now.receiver,
        now.targets,
        &credential,
    );
    wipe_credential(&mut credential);
    Ok(execute_fill(plan, browser).await)
}
