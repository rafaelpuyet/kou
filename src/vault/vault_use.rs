//! What the person sees before a saved account or card is used, and where its pictures come from.
use std::path::Path;

use futures_util::future::join_all;
use serde_json::Value;

use super::auto_crypto::last_digits;
use super::crypto::StoredCredential;
use super::file::load_vault;
use super::picture::{keep_icon, picture_of};
use super::store::{get_credential, logins_for_site};
use super::validate::extract_base_domain;

pub use kou_protocol::{Purchase, PurchaseItem, VaultAccount, VaultUse, VaultUseType};

const PICTURES: usize = 6;

/// The shop's own site: the one the agent names only if the page came through it.
pub fn shop_of(claimed: Option<&str>, site: &str, visited: &[String]) -> String {
    let origin = extract_base_domain(claimed.unwrap_or(""));
    if !origin.is_empty() && visited.iter().any(|item| item == &origin) {
        origin
    } else {
        site.to_owned()
    }
}

async fn site_logo(icon_links: &[String], site: &str) -> Option<String> {
    for icon in icon_links.iter().take(2) {
        if let Some(found) = picture_of(icon, site).await {
            return Some(found);
        }
    }
    None
}

async fn accounts_for(
    data_dir: &Path,
    chosen: &StoredCredential,
    site: &str,
    open: bool,
) -> Vec<VaultAccount> {
    let here = if open && chosen.kind() == "login" {
        logins_for_site(data_dir, site).ok()
    } else {
        None
    };
    let stored = load_vault(data_dir).unwrap_or_default();
    let others = stored.into_iter().filter(|item| {
        item.id() != chosen.id()
            && item.kind() == chosen.kind()
            && (item.kind() == "card" || here.as_ref().is_some_and(|ids| ids.contains(item.id())))
    });
    let mut accounts = Vec::new();
    for item in std::iter::once(chosen.clone()).chain(others) {
        let id = item.id().to_owned();
        let title = item.title().to_owned();
        if item.kind() == "login" {
            accounts.push(VaultAccount {
                id,
                title,
                last4: None,
            });
            continue;
        }
        let last4 = match item.last4() {
            Some(last4) => Some(last4.to_owned()),
            None => get_credential(data_dir, &id)
                .ok()
                .flatten()
                .and_then(|found| match found {
                    super::crypto::Credential::Card { number, .. } => Some(last_digits(&number)),
                    _ => None,
                }),
        };
        accounts.push(VaultAccount { id, title, last4 });
    }
    accounts
}

fn optional_text(
    object: &serde_json::Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<Option<String>, String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) if text.chars().count() <= max => Ok(Some(text.clone())),
        _ => Err(format!("{key} must be a short text")),
    }
}

/// Reads the purchase the agent describes, before anything is shown or typed.
pub fn validate_purchase(value: Option<&Value>) -> Result<Option<Purchase>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let object = value
        .as_object()
        .ok_or_else(|| "purchase must be an object".to_owned())?;
    let amount = object
        .get("amount")
        .and_then(Value::as_f64)
        .filter(|amount| amount.is_finite() && *amount > 0.0)
        .ok_or_else(|| "amount must be a positive number".to_owned())?;
    let currency = match object.get("currency").and_then(Value::as_str) {
        Some(code) if code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase()) => {
            code.to_owned()
        }
        _ => return Err("currency must be a three letter code".to_owned()),
    };
    let shop = optional_text(object, "shop", 80)?;
    let site = optional_text(object, "site", 120)?;
    let recurring = optional_text(object, "recurring", 100)?;
    let items = match object.get("items") {
        None | Some(Value::Null) => None,
        Some(Value::Array(entries)) if entries.len() <= 20 => {
            let mut items = Vec::with_capacity(entries.len());
            for entry in entries {
                let item = entry
                    .as_object()
                    .ok_or_else(|| "each item must be an object".to_owned())?;
                let name = optional_text(item, "name", 120)?
                    .ok_or_else(|| "each item needs a name".to_owned())?;
                let detail = optional_text(item, "detail", 120)?;
                let amount = match item.get("amount") {
                    None | Some(Value::Null) => None,
                    Some(Value::Number(number)) => Some(
                        number
                            .as_f64()
                            .filter(|value| value.is_finite())
                            .ok_or_else(|| "item amount must be a number".to_owned())?,
                    ),
                    Some(_) => return Err("item amount must be a number".to_owned()),
                };
                let image = optional_text(item, "image", 2_000)?;
                items.push(PurchaseItem {
                    name,
                    detail,
                    amount,
                    image,
                });
            }
            Some(items)
        }
        Some(Value::Array(_)) => return Err("too many items".to_owned()),
        _ => return Err("items must be a list".to_owned()),
    };
    Ok(Some(Purchase {
        amount,
        currency,
        shop,
        site,
        recurring,
        items,
    }))
}

pub struct DescribeOptions<'a> {
    pub data_dir: &'a Path,
    pub credential: &'a StoredCredential,
    pub site: String,
    pub receiver: Option<String>,
    /// Sites the open page went through on its own.
    pub visited: &'a [String],
    pub open: bool,
    pub purpose: Option<String>,
    pub purchase: Option<Purchase>,
    /// Candidate icon addresses from the open page, most important first.
    pub icon_links: Vec<String>,
}

pub async fn describe_use(options: DescribeOptions<'_>) -> VaultUse {
    let DescribeOptions {
        data_dir,
        credential,
        site,
        receiver,
        visited,
        open,
        purpose,
        purchase,
        icon_links,
    } = options;
    let origin = purchase
        .as_ref()
        .map(|purchase| shop_of(purchase.site.as_deref(), &site, visited))
        .unwrap_or_else(|| site.clone());
    let shop_site = (origin != site).then(|| origin.clone());
    let accounts = accounts_for(data_dir, credential, &site, open).await;
    let logo = if shop_site.is_none() {
        site_logo(&icon_links, &site).await
    } else {
        None
    };
    let items = purchase
        .as_ref()
        .and_then(|purchase| purchase.items.clone())
        .unwrap_or_default();
    let image_futures = items.iter().enumerate().map(|(index, item)| {
        let image = item.image.clone();
        let site = site.clone();
        async move {
            match image {
                Some(address) if index < PICTURES => picture_of(&address, &site).await,
                _ => None,
            }
        }
    });
    let images: Vec<Option<String>> = join_all(image_futures).await;
    if credential.kind() == "login"
        && let Some(logo) = &logo
    {
        keep_icon(data_dir, &site, Some(logo));
    }
    let purchase = purchase.map(|purchase| {
        let items: Vec<PurchaseItem> = items
            .iter()
            .enumerate()
            .map(|(index, item)| PurchaseItem {
                name: crate::util::logger::redact(&item.name),
                detail: item.detail.as_deref().map(crate::util::logger::redact),
                amount: item.amount,
                image: images.get(index).and_then(Clone::clone),
            })
            .collect();
        Purchase {
            amount: purchase.amount,
            currency: purchase.currency,
            shop: purchase.shop.as_deref().map(crate::util::logger::redact),
            site: shop_site,
            recurring: purchase
                .recurring
                .as_deref()
                .map(crate::util::logger::redact),
            items: Some(items),
        }
    });
    VaultUse {
        kind: if credential.kind() == "card" {
            VaultUseType::Card
        } else {
            VaultUseType::Login
        },
        site,
        receiver,
        logo,
        purpose: purpose.as_deref().map(crate::util::logger::redact),
        purchase,
        accounts,
    }
}
