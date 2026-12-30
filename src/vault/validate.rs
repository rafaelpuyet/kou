use std::net::IpAddr;

use serde_json::{Map, Value};
use url::Url;

use super::crypto::{Credential, VaultError};
use super::types::NewCredential;

// Shared suffixes where the registrable domain has three labels instead of two.
const MULTI_PART_SUFFIXES: &[&str] = &[
    "co.uk",
    "org.uk",
    "ac.uk",
    "gov.uk",
    "com.au",
    "net.au",
    "org.au",
    "co.nz",
    "co.jp",
    "ne.jp",
    "or.jp",
    "co.kr",
    "co.in",
    "co.za",
    "com.br",
    "com.mx",
    "com.ar",
    "com.es",
    "com.fr",
    "com.cn",
    "com.hk",
    "com.tw",
    "com.sg",
    "com.tr",
    "com.ua",
    "github.io",
    "gitlab.io",
    "pages.dev",
    "vercel.app",
    "netlify.app",
    "appspot.com",
    "herokuapp.com",
    "blogspot.com",
    "azurewebsites.net",
    "cloudfront.net",
    "amazonaws.com",
];

/// Registered base domain, or empty when the input has no registrable domain or is invalid.
pub fn extract_base_domain(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let input = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    };
    let Ok(url) = Url::parse(&input) else {
        return String::new();
    };
    let Some(host) = url.host_str() else {
        return String::new();
    };
    let host = host.to_ascii_lowercase();
    let host = host.trim_end_matches('.');
    if host.is_empty() {
        return String::new();
    }
    let ip_candidate = host.trim_start_matches('[').trim_end_matches(']');
    if ip_candidate.parse::<IpAddr>().is_ok() {
        return host.to_owned();
    }
    if host == "localhost" {
        return host.to_owned();
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 || labels.iter().any(|label| label.is_empty()) {
        return String::new();
    }
    let last_two = format!("{}.{}", labels[labels.len() - 2], labels[labels.len() - 1]);
    if MULTI_PART_SUFFIXES.contains(&last_two.as_str()) {
        if labels.len() <= 2 {
            return String::new();
        }
        return labels[labels.len() - 3..].join(".");
    }
    last_two
}

pub fn invalid_domain(value: &str) -> bool {
    extract_base_domain(value).is_empty()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Expiry {
    pub month: u32,
    pub year: u32,
}

pub fn parse_expiry(raw: &str) -> Option<Expiry> {
    let parsed = kou_protocol::parse_card_expiry(raw)?;
    Some(Expiry {
        month: parsed.month,
        year: parsed.year,
    })
}

fn invalid(message: &str) -> VaultError {
    VaultError::InvalidField(message.to_owned())
}

fn string_field<'a>(
    body: &'a Map<String, Value>,
    key: &str,
    label: &str,
) -> Result<&'a str, VaultError> {
    body.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(&format!("{label} is required")))
}

fn title_field(body: &Map<String, Value>) -> Result<String, VaultError> {
    let title = string_field(body, "title", "title")?.trim();
    if title.is_empty() {
        return Err(invalid("title cannot be empty"));
    }
    Ok(title.to_owned())
}

fn domain_field(body: &Map<String, Value>) -> Result<String, VaultError> {
    let raw = string_field(body, "domain", "domain")?.trim();
    if raw.is_empty() {
        return Err(invalid("value cannot be empty"));
    }
    let base = extract_base_domain(raw);
    if base.is_empty() {
        return Err(invalid("invalid domain: use a host like example.com"));
    }
    Ok(base)
}

pub fn normalize_login_input(body: &Map<String, Value>) -> Result<NewCredential, VaultError> {
    let title = title_field(body)?;
    let identifier = string_field(body, "identifier", "identifier")?.trim();
    if identifier.is_empty() {
        return Err(invalid("identifier cannot be empty"));
    }
    let password = string_field(body, "password", "password")?;
    if password.is_empty() {
        return Err(invalid("password cannot be empty"));
    }
    let domain = domain_field(body)?;
    Ok(NewCredential::Login {
        title,
        identifier: identifier.to_owned(),
        domain,
        password: password.to_owned(),
    })
}

pub fn normalize_card_input(body: &Map<String, Value>) -> Result<NewCredential, VaultError> {
    normalize_card_input_saved(body, None)
}

/// What was already `saved` is not questioned again: an earlier version accepted it.
pub fn normalize_card_input_saved(
    body: &Map<String, Value>,
    saved: Option<&Credential>,
) -> Result<NewCredential, VaultError> {
    let title = title_field(body)?;
    let number = string_field(body, "number", "number")?.trim();
    let saved_token = match saved {
        Some(Credential::Card { number, .. }) => Some(number.as_str()),
        _ => None,
    };
    if saved_token != Some(number) && !kou_protocol::valid_card_number(number) {
        return Err(invalid("invalid card number"));
    }
    let expiry = parse_expiry(string_field(body, "expiry", "expiry")?)
        .ok_or_else(|| invalid("invalid expiry: use MM/YY or MM/YYYY"))?;
    let same = saved.is_some_and(|saved| match saved {
        Credential::Card { month, year, .. } => {
            month.parse::<u32>().ok() == Some(expiry.month)
                && year.parse::<u32>().ok() == Some(expiry.year)
        }
        Credential::Login { .. } => false,
    });
    if !same
        && kou_protocol::card_expired_now(kou_protocol::CardExpiry {
            month: expiry.month,
            year: expiry.year,
        })
    {
        return Err(invalid("the card has expired"));
    }
    let cvv = string_field(body, "cvv", "cvv")?.trim();
    if cvv.len() < 3 || cvv.len() > 4 || !cvv.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid("invalid CVV"));
    }
    let number: String = number
        .chars()
        .filter(|ch| *ch != ' ' && *ch != '-')
        .collect();
    Ok(NewCredential::Card {
        title,
        number,
        cvv: cvv.to_owned(),
        month: expiry.month.to_string(),
        year: expiry.year.to_string(),
    })
}

/// What was left empty stays as it is saved.
pub fn normalize_changes(
    saved: &Credential,
    body: &Map<String, Value>,
) -> Result<NewCredential, VaultError> {
    let typed: Map<String, Value> = body
        .iter()
        .filter(|(_, value)| value.as_str() != Some(""))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let mut merged = Map::new();
    match saved {
        Credential::Login {
            title,
            identifier,
            domain,
            password,
            ..
        } => {
            merged.insert("title".to_owned(), Value::String(title.clone()));
            merged.insert("identifier".to_owned(), Value::String(identifier.clone()));
            merged.insert("domain".to_owned(), Value::String(domain.clone()));
            merged.insert("password".to_owned(), Value::String(password.clone()));
        }
        Credential::Card {
            title,
            number,
            cvv,
            month,
            year,
            ..
        } => {
            merged.insert("title".to_owned(), Value::String(title.clone()));
            merged.insert("number".to_owned(), Value::String(number.clone()));
            merged.insert("cvv".to_owned(), Value::String(cvv.clone()));
            merged.insert(
                "expiry".to_owned(),
                Value::String(format!("{month}/{year}")),
            );
        }
    }
    for (key, value) in typed {
        merged.insert(key, value);
    }
    match saved {
        Credential::Login { .. } => normalize_login_input(&merged),
        Credential::Card { .. } => normalize_card_input_saved(&merged, Some(saved)),
    }
}
