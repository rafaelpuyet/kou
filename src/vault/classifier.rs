//! Optional field classification: the model reads what the page declares, never a value, and
//! answers one verdict per field. The answer is parsed strictly; anything unusable returns null
//! and the heuristics decide instead.
use futures_util::future::BoxFuture;
use serde_json::Value;

use super::detector::{FieldFacts, FieldType};

pub const FIELD_VERDICT_INSTRUCTION: &str = "You classify the fields of a web page so a credential can be filled into the right boxes. You only read the facts you are given: tags, types, names, placeholders, patterns and options. You never see a value and you never write to the page. Answer with a JSON array and nothing else: one entry per field, in the order given. Each entry is one of: \"identifier\", \"password\", \"card-number\", \"card-expiry\", \"card-cvv\", \"none\". Use \"none\" for search boxes, newsletter inputs, checkboxes, hidden fields and anything that is not one of the four credential kinds. Prefer \"none\" when a field is ambiguous: filling the wrong box is worse than leaving one empty.";

/// What is about to be filled: a login looks for identity and password, a card for its numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FillKind {
    Login,
    Card,
}

impl FillKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Login => "login",
            Self::Card => "card",
        }
    }
}

impl std::fmt::Display for FillKind {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

pub fn build_field_verdict_prompt(facts: &[FieldFacts], kind: Option<FillKind>) -> String {
    let target = match kind {
        Some(FillKind::Card) => {
            "The value to fill is a payment card: card number, expiry date and security code, plus the cardholder identifier when the page asks for it."
        }
        Some(FillKind::Login) => {
            "The value to fill is a saved login: the identifier (user, email or account) and the password."
        }
        None => "The value to fill is a saved credential.",
    };
    let fields = serde_json::to_string_pretty(facts).unwrap_or_else(|_| "[]".to_owned());
    format!("Credential: {target}\nFields:\n{fields}\n\nAnswer only with the JSON array.")
}

fn verdict_alias(key: &str) -> Option<FieldType> {
    match key {
        "identifier" | "username" | "email" | "user" | "login" => Some(FieldType::Identifier),
        "password" | "pass" => Some(FieldType::Password),
        "card-number" | "cardnumber" | "card-number-field" => Some(FieldType::CardNumber),
        "card-expiry" | "expiry" | "expiration" => Some(FieldType::CardExpiry),
        "card-cvv" | "cvv" | "cvc" | "securitycode" => Some(FieldType::CardCvv),
        _ => None,
    }
}

fn to_verdict(value: &Value) -> Result<Option<FieldType>, ()> {
    let Value::String(text) = value else {
        return if value.is_null() { Ok(None) } else { Err(()) };
    };
    let key = text
        .trim()
        .to_lowercase()
        .replace('_', "-")
        .replace(' ', "");
    if key.is_empty() || key == "none" || key == "no" || key == "null" {
        return Ok(None);
    }
    if let Some(verdict) = verdict_alias(&key) {
        return Ok(Some(verdict));
    }
    let compact = key.replace('-', "");
    verdict_alias(&compact).map(Some).ok_or(())
}

/// Strict parse: the answer must cover every field, or it is unusable.
pub fn parse_field_verdicts(text: &str, expected: usize) -> Option<Vec<Option<FieldType>>> {
    let body = text.trim();
    if body.is_empty() {
        return None;
    }
    let start = body.find('[')?;
    let end = body.rfind(']')?;
    if end <= start {
        return None;
    }
    let parsed: Value = serde_json::from_str(&body[start..=end]).ok()?;
    let entries = parsed.as_array()?;
    if entries.len() != expected {
        return None;
    }
    let mut out = Vec::with_capacity(expected);
    for entry in entries {
        out.push(to_verdict(entry).ok()?);
    }
    Some(out)
}

/// Async, injectable classifier. Returning an error or `None` makes detection fall back to
/// the heuristics.
pub trait FieldClassifier: Send + Sync {
    fn classify<'a>(
        &'a self,
        facts: &'a [FieldFacts],
        kind: Option<FillKind>,
    ) -> BoxFuture<'a, Result<Option<Vec<Option<FieldType>>>, String>>;
}

impl<F> FieldClassifier for F
where
    F: for<'a> Fn(
            &'a [FieldFacts],
            Option<FillKind>,
        ) -> BoxFuture<'a, Result<Option<Vec<Option<FieldType>>>, String>>
        + Send
        + Sync,
{
    fn classify<'a>(
        &'a self,
        facts: &'a [FieldFacts],
        kind: Option<FillKind>,
    ) -> BoxFuture<'a, Result<Option<Vec<Option<FieldType>>>, String>> {
        (self)(facts, kind)
    }
}
