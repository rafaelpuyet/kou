//! Small pieces that turn a located page and a purchase into what the fill and its approval need.
use std::path::Path;

use serde_json::{Value, json};

use super::auto::Payment;
use super::crypto::Credential;
use super::detector_types::FieldType;
use super::store::get_credential;
use super::vault_use::{Purchase, shop_of};

pub fn domain_mismatch(site: &str, credential: &Credential) -> Option<String> {
    let Credential::Login { domain, .. } = credential else {
        return None;
    };
    let allowed = super::validate::extract_base_domain(domain);
    if allowed.is_empty() {
        return Some("credential has no authorized domain; remove it and add it again".to_owned());
    }
    (site != allowed).then(|| format!("domain mismatch: credential is not authorized for {site}"))
}

pub fn kind_of(kind: &str) -> super::classifier::FillKind {
    if kind == "card" {
        super::classifier::FillKind::Card
    } else {
        super::classifier::FillKind::Login
    }
}

pub fn check_credential(
    data_dir: &Path,
    chosen: &str,
    kind: &str,
    site: &str,
    original_id: &str,
) -> Result<Credential, Value> {
    let missing = json!({"error": format!("credential not found: {original_id}")});
    let credential = match get_credential(data_dir, chosen) {
        Ok(Some(credential)) => credential,
        Ok(None) => return Err(missing),
        Err(error) => return Err(error.to_json()),
    };
    if credential.kind() != kind {
        return Err(missing);
    }
    if let Some(message) = domain_mismatch(site, &credential) {
        return Err(json!({"error": message}));
    }
    Ok(credential)
}

fn unique_push(list: &mut Vec<String>, value: String) {
    if !value.is_empty() && !list.contains(&value) {
        list.push(value);
    }
}

pub fn payment_of(
    purchase: Option<&Purchase>,
    site: &str,
    visited: &[String],
    receiver: Option<&str>,
    targets: &[crate::vault::FieldTarget],
) -> Option<Payment> {
    let purchase = purchase?.clone();
    let shop = shop_of(purchase.site.as_deref(), site, visited);
    let mut path = Vec::new();
    for item in visited {
        unique_push(&mut path, item.clone());
    }
    unique_push(&mut path, site.to_owned());
    unique_push(&mut path, receiver.unwrap_or(site).to_owned());
    let mut parts: Vec<FieldType> = Vec::new();
    for target in targets {
        if !parts.contains(&target.field.field_type) {
            parts.push(target.field.field_type);
        }
    }
    Some(Payment {
        purchase,
        shop,
        path,
        parts,
    })
}
