//! Automatic credential use: the limits a person sets and the ledger of what was spent.
use std::path::Path;

use serde_json::{Value, json};

use super::crypto::VaultError;
use super::crypto::{SCRYPT_PARAMS, ScryptParams};
use super::detector::FieldType;
use super::pin::unlock_vault_with_params;
use super::state::take_pin_entry;
use super::store::change_auto;
use super::types::{AutoUse, AutoValue, Spent};
use super::validate::extract_base_domain;
use super::vault_use::Purchase;

/// A payment typed in two steps of the same page counts once.
pub const SAME_PAYMENT_MS: u64 = 15 * 60_000;

#[derive(Debug, Clone, PartialEq)]
pub struct AutoRule {
    pub currency: String,
    pub per_purchase: Option<f64>,
    pub per_month: Option<f64>,
    /// None is any shop.
    pub shops: Option<Vec<String>>,
}

fn month_of(at: u64) -> String {
    use chrono::{Datelike, TimeZone};
    match chrono::Local.timestamp_millis_opt(at as i64) {
        chrono::LocalResult::Single(date) => format!("{}-{}", date.year(), date.month0()),
        _ => String::new(),
    }
}

fn held_of(item: &Spent) -> f64 {
    item.shown.unwrap_or(item.amount)
}

fn this_month(auto: &AutoUse, amount_of: impl Fn(&Spent) -> f64, now: u64) -> f64 {
    let month = month_of(now);
    auto.spent
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|item| month_of(item.at) == month)
        .map(&amount_of)
        .sum()
}

/// What the apps show and edit; the ledger stays inside.
pub fn auto_summary(auto: &AutoUse) -> Value {
    let mut clean = auto.clone();
    clean.spent = None;
    let mut value = serde_json::to_value(&clean).unwrap_or_else(|_| json!({}));
    if let Some(object) = value.as_object_mut() {
        for key in ["perPurchase", "perMonth"] {
            if let Some(number) = object.get(key).and_then(Value::as_f64)
                && number.fract() == 0.0
            {
                object.insert(key.to_owned(), json!(number as i64));
            }
        }
        if auto.currency.is_some() {
            let spent = this_month(auto, |item| item.amount, super::state::now_ms());
            let spent = if spent.fract() == 0.0 {
                json!(spent as i64)
            } else {
                json!(spent)
            };
            object.insert("spent".to_owned(), spent);
        }
    }
    value
}

fn invalid(message: &str) -> VaultError {
    VaultError::InvalidField(message.to_owned())
}

fn limit(value: Option<&Value>, name: &str) -> Result<Option<f64>, VaultError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => match number.as_f64() {
            Some(amount) if amount.is_finite() && amount > 0.0 => Ok(Some(amount)),
            _ => Err(invalid(&format!("{name} must be a positive number"))),
        },
        _ => Err(invalid(&format!("{name} must be a positive number"))),
    }
}

pub fn parse_rule(kind: &str, raw: &Value) -> Result<AutoRule, VaultError> {
    let body = raw.as_object();
    if kind == "login" {
        return Ok(AutoRule {
            currency: String::new(),
            per_purchase: None,
            per_month: None,
            shops: Some(Vec::new()),
        });
    }
    let empty = serde_json::Map::new();
    let body = body.unwrap_or(&empty);
    let currency = match body.get("currency").and_then(Value::as_str) {
        Some(code) if code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase()) => {
            code.to_owned()
        }
        _ => return Err(invalid("currency must be a three letter code")),
    };
    let per_purchase = limit(body.get("perPurchase"), "perPurchase")?;
    let per_month = limit(body.get("perMonth"), "perMonth")?;
    let shops = match body.get("shops") {
        Some(Value::Null) => None,
        Some(Value::Array(items)) => {
            let mut sites: Vec<String> = Vec::new();
            for item in items {
                let site = item.as_str().map(extract_base_domain).unwrap_or_default();
                if site.is_empty() {
                    return Err(invalid("invalid shop: use a host like example.com"));
                }
                if !sites.contains(&site) {
                    sites.push(site);
                }
            }
            Some(sites)
        }
        _ => Some(Vec::new()),
    };
    if shops.is_none() && per_purchase.is_none() && per_month.is_none() {
        return Err(invalid("any shop needs a limit"));
    }
    Ok(AutoRule {
        currency,
        per_purchase,
        per_month,
        shops,
    })
}

/// Marks a saved account or card as usable without asking, or as asking again. Turning it on or
/// changing it takes the PIN.
pub fn set_auto(
    data_dir: &Path,
    id: &str,
    raw: &Value,
    pin: Option<&str>,
) -> Result<(), VaultError> {
    set_auto_with_params(data_dir, id, raw, pin, &SCRYPT_PARAMS)
}

pub fn set_auto_with_params(
    data_dir: &Path,
    id: &str,
    raw: &Value,
    pin: Option<&str>,
    params: &ScryptParams,
) -> Result<(), VaultError> {
    if !raw.is_null() {
        unlock_vault_with_params(data_dir, pin.unwrap_or(""), params)?;
        // This entry changed a setting: it approves nothing else.
        take_pin_entry(data_dir, 0);
    }
    let changed = change_auto(data_dir, id, |credential| {
        if raw.is_null() {
            return Ok(Some(None));
        }
        let current = credential.auto().cloned().unwrap_or_default();
        if credential.kind() == "login" {
            return Ok(Some(Some(current)));
        }
        let rule = parse_rule(credential.kind(), raw)?;
        let mut next = current;
        next.currency = Some(rule.currency);
        next.per_purchase = Some(match rule.per_purchase {
            Some(value) => AutoValue::Value(value),
            None => AutoValue::Null,
        });
        next.per_month = Some(match rule.per_month {
            Some(value) => AutoValue::Value(value),
            None => AutoValue::Null,
        });
        next.shops = Some(match rule.shops {
            Some(shops) => AutoValue::Value(shops),
            None => AutoValue::Null,
        });
        Ok(Some(Some(next)))
    })?;
    if !changed {
        return Err(VaultError::NotFound);
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct Payment {
    pub purchase: Purchase,
    /// The shop as the browser saw it, never as the agent says.
    pub shop: String,
    /// Every site the tab went through and the one that gets the card.
    pub path: Vec<String>,
    /// The parts of the card that the page asks for.
    pub parts: Vec<FieldType>,
}

/// A payment already counted, and what was still missing if it is the next step of an earlier one.
#[derive(Debug, Clone, PartialEq)]
pub struct Counted {
    pub at: u64,
    pub way: String,
    pub before: Option<Vec<String>>,
}

fn way_of(payment: &Payment) -> String {
    let mut parts = vec![payment.shop.clone()];
    parts.extend(payment.path.iter().cloned());
    format!("{} {}", payment.purchase.currency, parts.join(">"))
}

fn earlier<'a>(auto: &'a AutoUse, payment: &Payment, now: u64) -> Option<&'a Spent> {
    let way = way_of(payment);
    auto.spent.as_deref()?.iter().find(|item| {
        item.left.is_some()
            && item.way == way
            && item.amount == payment.purchase.amount
            && now.saturating_sub(item.at) < SAME_PAYMENT_MS
            && payment.parts.iter().all(|part| {
                item.left
                    .as_ref()
                    .is_some_and(|left| left.iter().any(|p| p == part.as_str()))
            })
    })
}

fn fits(auto: &AutoUse, payment: &Payment, now: u64, shown: f64) -> bool {
    let purchase = &payment.purchase;
    if auto.currency.as_deref() != Some(purchase.currency.as_str())
        || purchase.recurring.is_some()
        || !auto.allows_shop(&payment.shop)
    {
        return false;
    }
    if let Some(limit) = auto.per_purchase_limit()
        && shown > limit
    {
        return false;
    }
    let Some(limit) = auto.per_month_limit() else {
        return true;
    };
    let step = earlier(auto, payment, now);
    let month = month_of(now);
    let spent: f64 = auto
        .spent
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|item| {
            month_of(item.at) == month
                && !step.is_some_and(|step| step.at == item.at && step.way == item.way)
        })
        .map(held_of)
        .sum();
    let step_held = step.map(held_of).unwrap_or(0.0);
    spent + shown.max(step_held) <= limit
}

/// The amount the limits are held to when this payment needs nobody, or null when the person
/// decides. `observed` is the largest amount the page shows, when the rule has a limit.
pub fn pays_alone(
    auto: Option<&AutoUse>,
    payment: &Payment,
    observed: Option<f64>,
    now: u64,
) -> Option<f64> {
    let auto = auto?;
    if !fits(auto, payment, now, payment.purchase.amount) {
        return None;
    }
    if auto.per_purchase_limit().is_none() && auto.per_month_limit().is_none() {
        return Some(payment.purchase.amount);
    }
    let shown = observed?;
    fits(auto, payment, now, shown).then_some(shown)
}

/// Counts it before anything is typed; null when it no longer fits.
pub fn reserve_payment(
    data_dir: &Path,
    id: &str,
    payment: &Payment,
    shown: f64,
    now: u64,
) -> Result<Option<Counted>, VaultError> {
    let mut counted: Option<Counted> = None;
    let changed = change_auto(data_dir, id, |credential| {
        let Some(auto) = credential.auto() else {
            return Ok(None);
        };
        if !fits(auto, payment, now, shown) {
            return Ok(None);
        }
        let step = earlier(auto, payment, now);
        let way = way_of(payment);
        let amount = payment.purchase.amount;
        let held = shown.max(step.map(held_of).unwrap_or(0.0));
        let at = step.map(|item| item.at).unwrap_or(now);
        counted = Some(Counted {
            at,
            way: way.clone(),
            before: step.and_then(|item| item.left.clone()),
        });
        let month = month_of(now);
        let mut spent: Vec<Spent> = auto
            .spent
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter(|item| {
                !step.is_some_and(|step| step.at == item.at && step.way == item.way)
                    && (month_of(item.at) == month || item.left.is_some())
            })
            .cloned()
            .collect();
        spent.push(Spent {
            at,
            way,
            amount,
            shown: (held != amount).then_some(held),
            left: None,
        });
        let mut next = auto.clone();
        next.spent = Some(spent);
        Ok(Some(Some(next)))
    })?;
    if !changed {
        return Ok(counted);
    }
    Ok(counted)
}

/// What became of a counted payment that did not fill the whole card: the parts still to be asked
/// for, or null if nothing was typed.
pub fn settle_payment(
    data_dir: &Path,
    id: &str,
    counted: &Counted,
    missing: Option<Vec<String>>,
) -> Result<(), VaultError> {
    let left = match missing {
        None => counted.before.clone(),
        Some(items) => Some(
            items
                .into_iter()
                .filter(|part| {
                    counted
                        .before
                        .as_ref()
                        .is_none_or(|before| before.contains(part))
                })
                .collect(),
        ),
    };
    change_auto(data_dir, id, |credential| {
        let Some(auto) = credential.auto() else {
            return Ok(None);
        };
        let spent = auto
            .spent
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter_map(|item| {
                if item.at != counted.at || item.way != counted.way {
                    return Some(item.clone());
                }
                left.as_ref().map(|left| {
                    let mut kept = item.clone();
                    kept.left = Some(left.clone());
                    kept
                })
            })
            .collect();
        let mut next = auto.clone();
        next.spent = Some(spent);
        Ok(Some(Some(next)))
    })?;
    Ok(())
}

pub fn random_payment_id() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 4];
    rand::rng().fill(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
