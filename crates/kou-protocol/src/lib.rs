//! Shared gateway protocol: request and response shapes exchanged with the desktop and
//! mobile clients. Requests reject unknown fields; responses tolerate them so an older
//! client keeps reading a newer server.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub mod call;
pub mod card;
pub mod common;
pub mod config;
mod config_catalog;
pub mod events;
pub mod messages;
pub mod pairing;
pub mod setup;
pub mod tunnel;
pub mod update;
pub mod voice;

pub use call::*;
pub use card::*;
pub use common::*;
pub use config::*;
pub use events::*;
pub use messages::*;
pub use pairing::*;
pub use setup::*;
pub use tunnel::*;
pub use update::*;
pub use voice::*;

/// `SaidRole` names a chat author in a sidebar row and in a call turn.
pub use messages::SaidRole;

/// A value interpolated into a localized copy key by a client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TextParam {
    Text(String),
    Number(f64),
}

pub type TextParams = BTreeMap<String, TextParam>;

/// Accepts a number or a numeric string, as query parameters arrive.
pub(crate) mod coerce {
    use serde::{Deserialize, Deserializer};

    pub fn number_or_string<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = Option::<serde_json::Value>::deserialize(deserializer)?;
        Ok(value.and_then(|value| match value {
            serde_json::Value::Number(number) => number.as_u64(),
            serde_json::Value::String(text) => text.trim().parse::<u64>().ok(),
            _ => None,
        }))
    }
}

/// A flag the protocol defines as `true` when present, never `false`.
pub(crate) mod true_flag {
    use serde::{Deserialize, Deserializer};

    pub fn is_not_true(value: &Option<bool>) -> bool {
        !matches!(value, Some(true))
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<bool>, D::Error>
    where
        D: Deserializer<'de>,
    {
        match Option::<bool>::deserialize(deserializer)? {
            Some(false) => Err(serde::de::Error::custom("expected true or absent")),
            other => Ok(other),
        }
    }
}

pub fn is_lower_hex_32(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

pub fn is_hex_64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Parses a `major.minor.patch` version into numbers; anything else is rejected.
pub fn parse_semver(value: &str) -> Option<(u64, u64, u64)> {
    let mut parts = value.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}
