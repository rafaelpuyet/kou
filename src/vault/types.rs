use serde::{Deserialize, Serialize};

use super::crypto::{Credential, StoredCredential};

/// A field the client may send as a value or as `null` (no limit / any shop).
#[derive(Debug, Clone, PartialEq)]
pub enum AutoValue<T> {
    Value(T),
    Null,
}

impl<T: Serialize> Serialize for AutoValue<T> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            AutoValue::Value(value) => value.serialize(serializer),
            AutoValue::Null => serializer.serialize_none(),
        }
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for AutoValue<T> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(match Option::<T>::deserialize(deserializer)? {
            Some(value) => AutoValue::Value(value),
            None => AutoValue::Null,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spent {
    pub at: u64,
    pub way: String,
    pub amount: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shown: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left: Option<Vec<String>>,
}

/// How a credential is used without asking. For an account it is empty; limits and shops are
/// for cards.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoUse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    /// Null is no limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub per_purchase: Option<AutoValue<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub per_month: Option<AutoValue<f64>>,
    /// Null is any shop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shops: Option<AutoValue<Vec<String>>>,
    /// `shown`: the largest amount on the page, when it was not the one paid. `left`: the parts
    /// of the card that the page had still not asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spent: Option<Vec<Spent>>,
}

impl AutoUse {
    pub fn per_purchase_limit(&self) -> Option<f64> {
        match &self.per_purchase {
            Some(AutoValue::Value(value)) => Some(*value),
            _ => None,
        }
    }

    pub fn per_month_limit(&self) -> Option<f64> {
        match &self.per_month {
            Some(AutoValue::Value(value)) => Some(*value),
            _ => None,
        }
    }

    pub fn allows_shop(&self, shop: &str) -> bool {
        match &self.shops {
            Some(AutoValue::Null) => true,
            Some(AutoValue::Value(shops)) => shops.iter().any(|item| item == shop),
            None => false,
        }
    }
}

/// A card typed in part, whose missing fields the page may ask for in a next step.
#[derive(Debug, Clone, PartialEq)]
pub struct StartedPayment {
    pub payment: String,
    pub key: String,
    pub left: Vec<String>,
    pub card: String,
    pub at: u64,
}

/// `missing`: the chat does not have that payment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettledPayment {
    Marked,
    Already,
    Missing,
}

impl SettledPayment {
    pub fn as_str(self) -> &'static str {
        match self {
            SettledPayment::Marked => "marked",
            SettledPayment::Already => "already",
            SettledPayment::Missing => "missing",
        }
    }
}

/// A credential before it gets an id and is sealed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum NewCredential {
    Login {
        title: String,
        identifier: String,
        domain: String,
        password: String,
    },
    Card {
        title: String,
        number: String,
        cvv: String,
        month: String,
        year: String,
    },
}

impl NewCredential {
    pub fn title(&self) -> &str {
        match self {
            NewCredential::Login { title, .. } | NewCredential::Card { title, .. } => title,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            NewCredential::Login { .. } => "login",
            NewCredential::Card { .. } => "card",
        }
    }

    pub fn with_id(self, id: String) -> Credential {
        match self {
            NewCredential::Login {
                title,
                identifier,
                domain,
                password,
            } => Credential::Login {
                id,
                title,
                identifier,
                domain,
                password,
                notes: None,
                auto: None,
            },
            NewCredential::Card {
                title,
                number,
                cvv,
                month,
                year,
            } => Credential::Card {
                id,
                title,
                number,
                cvv,
                month,
                year,
                domain: None,
                notes: None,
                auto: None,
            },
        }
    }
}

/// Non-sensitive identity that list and save operations may return.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialSummary {
    pub id: String,
    pub title: String,
    #[serde(rename = "type")]
    pub kind: String,
}

impl StoredCredential {
    pub fn id(&self) -> &str {
        match self {
            StoredCredential::Login { id, .. } | StoredCredential::Card { id, .. } => id,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            StoredCredential::Login { .. } => "login",
            StoredCredential::Card { .. } => "card",
        }
    }

    pub fn title(&self) -> &str {
        match self {
            StoredCredential::Login { title, .. } | StoredCredential::Card { title, .. } => title,
        }
    }

    pub fn last4(&self) -> Option<&str> {
        match self {
            StoredCredential::Card { last4, .. } => last4.as_deref(),
            StoredCredential::Login { .. } => None,
        }
    }
}

impl Credential {
    pub fn id(&self) -> &str {
        match self {
            Credential::Login { id, .. } | Credential::Card { id, .. } => id,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Credential::Login { .. } => "login",
            Credential::Card { .. } => "card",
        }
    }

    pub fn auto(&self) -> Option<&super::types::AutoUse> {
        match self {
            Credential::Login { auto, .. } | Credential::Card { auto, .. } => auto.as_ref(),
        }
    }

    pub fn with_auto(mut self, value: Option<super::types::AutoUse>) -> Self {
        match &mut self {
            Credential::Login { auto, .. } | Credential::Card { auto, .. } => *auto = value,
        }
        self
    }

    pub fn notes(&self) -> Option<&String> {
        match self {
            Credential::Login { notes, .. } | Credential::Card { notes, .. } => notes.as_ref(),
        }
    }
}
