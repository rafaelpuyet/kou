//! Types the credential into its fields the way a person does. Nothing about a value leaves
//! the fill result: a field either kept it or it did not.
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::classifier::FillKind;
use super::crypto::Credential;
use super::detector::{DetectedField, FieldType};
use super::fill::VaultFillPlan;
use super::format::format_expiry;
use super::locate::{FieldTarget, PageSnapshot};

pub const FIELD_TIMEOUT_MS: u64 = 5_000;
/// A page may reformat or reject what was typed on its next render.
pub const SETTLE_MS: u64 = 60;

/// Picks the credential value a field wants, already formatted for it.
pub fn value_for_field(credential: &Credential, field: &DetectedField) -> Option<String> {
    match credential {
        Credential::Login {
            identifier,
            password,
            ..
        } => match field.field_type {
            FieldType::Identifier => Some(identifier.clone()),
            FieldType::Password => Some(password.clone()),
            _ => None,
        },
        Credential::Card {
            number,
            cvv,
            month,
            year,
            ..
        } => match field.field_type {
            FieldType::CardNumber => Some(number.clone()),
            FieldType::CardCvv => Some(cvv.clone()),
            FieldType::CardExpiry => Some(format_expiry(
                month.parse::<u32>().ok(),
                year.parse::<u32>().ok(),
                field,
            )),
            _ => None,
        },
    }
}

/// The page may group or reformat a number or a user name, never a password.
pub fn kept_value(field: &DetectedField, value: &str, now: &str) -> bool {
    if now == value {
        return true;
    }
    if field.field_type == FieldType::Password {
        return false;
    }
    let bare = |text: &str| {
        text.to_lowercase()
            .chars()
            .filter(|ch| ch.is_alphanumeric())
            .collect::<String>()
    };
    let expected = bare(value);
    !expected.is_empty() && bare(now) == expected
}

/// In-process browser typing seam. A fake records the fields; the real adapter drives the
/// browser session and registers protection before any value is typed.
pub trait FieldFiller: Send + Sync {
    fn protect<'a>(&'a self, plan: &'a VaultFillPlan) -> BoxFuture<'a, ()> {
        let _ = plan;
        Box::pin(async {})
    }

    fn fill_field<'a>(&'a self, target: &'a FieldTarget, value: &'a str) -> BoxFuture<'a, bool>;
}

/// The browser side of a fill: prints a fresh snapshot of the current page and types values.
pub trait BrowserFiller: FieldFiller {
    fn snapshot<'a>(&'a self) -> BoxFuture<'a, Result<PageSnapshot, String>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FillStatus {
    Filled,
    Partial,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum VaultFillOutcome {
    Done {
        status: FillStatus,
        filled: Vec<FieldType>,
        missing: Vec<FieldType>,
        note: String,
    },
    Error {
        error: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        missing: Option<Vec<FieldType>>,
    },
}

impl VaultFillOutcome {
    pub fn error(message: impl Into<String>) -> Self {
        VaultFillOutcome::Error {
            error: message.into(),
            missing: None,
        }
    }

    pub fn status(&self) -> Option<FillStatus> {
        match self {
            VaultFillOutcome::Done { status, .. } => Some(*status),
            VaultFillOutcome::Error { .. } => None,
        }
    }

    pub fn error_message(&self) -> Option<&str> {
        match self {
            VaultFillOutcome::Done { .. } => None,
            VaultFillOutcome::Error { error, .. } => Some(error),
        }
    }

    pub fn filled(&self) -> &[FieldType] {
        match self {
            VaultFillOutcome::Done { filled, .. } => filled,
            VaultFillOutcome::Error { .. } => &[],
        }
    }

    pub fn missing(&self) -> &[FieldType] {
        match self {
            VaultFillOutcome::Done { missing, .. } => missing,
            VaultFillOutcome::Error { missing, .. } => missing.as_deref().unwrap_or(&[]),
        }
    }

    pub fn to_json(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// What one typed plan produced: the outcome plus which fields the page saw, kept or not.
pub struct FillRun {
    pub outcome: VaultFillOutcome,
    pub keys: Vec<FieldType>,
    pub typed: Vec<FieldType>,
    pub refused: Vec<FieldType>,
}

/// Applies the plan through the injected filler and reports what the page kept. Values stay
/// out of the outcome; the plan's buffers are cleared as soon as typing ends.
pub async fn execute_fill<F: FieldFiller + ?Sized>(
    plan: VaultFillPlan,
    filler: &F,
) -> VaultFillOutcome {
    execute_fill_tracked(plan, filler).await.outcome
}

pub async fn execute_fill_tracked<F: FieldFiller + ?Sized>(
    mut plan: VaultFillPlan,
    filler: &F,
) -> FillRun {
    filler.protect(&plan).await;
    let keys: Vec<FieldType> = match plan.kind() {
        FillKind::Login => vec![FieldType::Identifier, FieldType::Password],
        FillKind::Card => vec![
            FieldType::CardNumber,
            FieldType::CardExpiry,
            FieldType::CardCvv,
        ],
    };
    let mut parts: Vec<(FieldType, bool)> = keys.iter().map(|key| (*key, false)).collect();
    let mut refused: Vec<FieldType> = Vec::new();
    let mut typed: Vec<FieldType> = Vec::new();
    for planned in plan.targets() {
        let target = FieldTarget {
            frame: planned.frame,
            field: planned.field.clone(),
        };
        let value = planned.value();
        if !value.is_empty() {
            typed.push(planned.field.field_type);
        }
        let done = !value.is_empty() && filler.fill_field(&target, value).await;
        if done {
            if let Some(part) = parts
                .iter_mut()
                .find(|(field_type, _)| *field_type == planned.field.field_type)
            {
                part.1 = true;
            }
        } else if !refused.contains(&planned.field.field_type) {
            refused.push(planned.field.field_type);
        }
    }
    plan.clear();

    let filled: Vec<FieldType> = parts
        .iter()
        .filter(|(field_type, done)| *done && !refused.contains(field_type))
        .map(|(field_type, _)| *field_type)
        .collect();
    let missing: Vec<FieldType> = parts
        .iter()
        .filter(|(field_type, _)| !filled.contains(field_type))
        .map(|(field_type, _)| *field_type)
        .collect();
    let outcome = if filled.is_empty() {
        VaultFillOutcome::Error {
            error: "the page did not accept the values; use browser handoff".to_owned(),
            missing: Some(missing),
        }
    } else if missing.is_empty() {
        VaultFillOutcome::Done {
            status: FillStatus::Filled,
            filled,
            missing,
            note: "Nothing was submitted. Press the page's button and check that it worked."
                .to_owned(),
        }
    } else {
        let note = if refused.is_empty() {
            "This page does not show the missing fields. If it asks for them in a next step, press its button and call fill again there."
                .to_owned()
        } else {
            let names = refused
                .iter()
                .map(|field_type| field_type.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            format!("The page did not accept {names}. Use browser handoff for what is missing.")
        };
        VaultFillOutcome::Done {
            status: FillStatus::Partial,
            filled,
            missing,
            note,
        }
    };
    FillRun {
        outcome,
        keys,
        typed,
        refused,
    }
}
