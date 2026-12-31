//! Approval argument redaction and size-fitting details shown to the person before deciding.
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

const DETAILS_CHARS: usize = 20_000;

pub static SECRET_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:password|passphrase|secret|token|(?:api|private)[_-]?key|(?:access|refresh)[_-]?token|authorization|cookie)$").expect("secret field")
});
static RECIPIENT_FIELD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:to|cc|bcc|recipients?)$").expect("recipient field"));
static URL_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b[a-z][a-z0-9+.-]{0,30}://[^/\\\s"'?#:@\[]{0,300}:"#).expect("url prefix")
});
static PORT_GUARD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{0,5}[?#\\]").expect("port guard"));

static SECRET_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b",
        r"\bgsk_[A-Za-z0-9]{20,}\b",
        r"\bsk-ant-[A-Za-z0-9_-]{20,}\b",
        r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b",
        r"\b\d{6,}:[A-Za-z0-9_-]{30,}\b",
        r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b",
        r"\bBearer\s+[A-Za-z0-9._-]{8,}",
        r"\bBasic\s+[A-Za-z0-9+/=]{8,}",
        r"\bghp_[A-Za-z0-9]{20,}\b",
        r"\bgithub_pat_[A-Za-z0-9_]{20,}\b",
        r"\bAKIA[0-9A-Z]{16}\b",
        r#"(["']?(?:api[_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*)["']?[^\s"',;}]{8,}["']?"#,
    ]
    .into_iter()
    .map(|pattern| Regex::new(&format!("(?i){pattern}")).expect("secret pattern"))
    .collect()
});
static URL_CREDENTIALS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(https?://)[^/\s:@]+:[^/\s@]+@").expect("url credentials"));
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b").expect("email")
});

pub fn redact_secrets(text: &str) -> String {
    let mut out = text.to_owned();
    for pattern in SECRET_PATTERNS.iter() {
        out = pattern.replace_all(&out, "[REDACTED]").into_owned();
    }
    out
}

/// What a person reads on screen: addresses stay, credentials do not.
pub fn redact(text: &str) -> String {
    let hidden = URL_CREDENTIALS.replace_all(text, "${1}[REDACTED]@");
    let secrets = redact_secrets(&hidden);
    EMAIL.replace_all(&secrets, "[REDACTED]").into_owned()
}

/// Only the password inside a URL userinfo is hidden: before it may be the real host.
fn redact_url_passwords(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for prefix in URL_PREFIX.find_iter(text) {
        if prefix.start() < cursor {
            continue;
        }
        let after = &text[prefix.end()..];
        let window: String = after.chars().take(1001).collect();
        let mut consumed = 0;
        let mut password = String::new();
        let mut terminated = false;
        for character in window.chars() {
            if consumed == 1000 {
                break;
            }
            consumed += character.len_utf8();
            if character == '@' {
                terminated = true;
                break;
            }
            if matches!(
                character,
                '/' | '\\' | '"' | '\'' | '`' | ';' | '&' | '|' | '$' | '(' | ')' | '<' | '>'
            ) || character.is_whitespace()
            {
                break;
            }
            password.push(character);
        }
        if !terminated {
            continue;
        }
        if PORT_GUARD.is_match(&password) {
            continue;
        }
        out.push_str(&text[cursor..prefix.end()]);
        out.push_str("[REDACTED]@");
        cursor = prefix.end() + consumed;
    }
    out.push_str(&text[cursor..]);
    out
}

pub fn shortest_secret_value(value: &Value) -> Value {
    match value {
        Value::String(text) => Value::String(redact_secrets(&redact_url_passwords(text))),
        Value::Array(items) => Value::Array(items.iter().map(shortest_secret_value).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (key, item) in map {
                let safe = if SECRET_FIELD.is_match(key) {
                    Value::String("[REDACTED]".to_owned())
                } else {
                    shortest_secret_value(item)
                };
                out.insert(key.clone(), safe);
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalDetails {
    pub details: Option<String>,
    pub details_shortened: bool,
    pub recipients_shortened: bool,
}

#[derive(Clone, Copy)]
struct Limit {
    text: Option<usize>,
    entries: Option<usize>,
    depth: Option<usize>,
    keep_recipients: bool,
}

const LIMITS: [Limit; 7] = [
    Limit {
        text: None,
        entries: None,
        depth: None,
        keep_recipients: false,
    },
    Limit {
        text: Some(4000),
        entries: None,
        depth: None,
        keep_recipients: false,
    },
    Limit {
        text: Some(1000),
        entries: None,
        depth: None,
        keep_recipients: false,
    },
    Limit {
        text: Some(300),
        entries: None,
        depth: None,
        keep_recipients: false,
    },
    Limit {
        text: Some(300),
        entries: Some(100),
        depth: Some(6),
        keep_recipients: false,
    },
    Limit {
        text: Some(100),
        entries: Some(50),
        depth: Some(4),
        keep_recipients: false,
    },
    Limit {
        text: Some(20),
        entries: Some(20),
        depth: Some(1),
        keep_recipients: false,
    },
];

fn names_recipient(key: &str, value: &Value) -> bool {
    RECIPIENT_FIELD.is_match(key)
        || match value {
            Value::Object(map) => map.iter().any(|(key, item)| names_recipient(key, item)),
            Value::Array(items) => items.iter().any(|item| names_recipient("", item)),
            _ => false,
        }
}

fn clip(text: &str, limit: usize) -> String {
    if text.chars().count() > limit {
        format!("{}…", text.chars().take(limit).collect::<String>())
    } else {
        text.to_owned()
    }
}

fn shorten(value: &Value, limit: Limit, depth: usize) -> Value {
    match value {
        Value::String(text) => Value::String(clip(text, limit.text.unwrap_or(usize::MAX))),
        Value::Array(items) => {
            if limit.depth.is_some_and(|max| depth >= max)
                && !(limit.keep_recipients && names_recipient("", value))
            {
                return Value::String(clip(&value.to_string(), limit.text.unwrap_or(usize::MAX)));
            }
            Value::Array(
                items
                    .iter()
                    .map(|item| shorten(item, limit, depth + 1))
                    .collect(),
            )
        }
        Value::Object(map) => {
            if limit.depth.is_some_and(|max| depth >= max)
                && !(limit.keep_recipients && names_recipient("", value))
            {
                return Value::String(clip(&value.to_string(), limit.text.unwrap_or(usize::MAX)));
            }
            let mut entries: Vec<(String, Value)> = map
                .iter()
                .map(|(key, item)| (key.clone(), item.clone()))
                .collect();
            if let Some(max) = limit.entries
                && entries.len() > max
            {
                let (recipients, others): (Vec<_>, Vec<_>) = entries
                    .into_iter()
                    .partition(|(key, item)| names_recipient(key, item));
                entries = if limit.keep_recipients {
                    recipients
                        .into_iter()
                        .chain(others.into_iter().take(max))
                        .collect()
                } else {
                    recipients.into_iter().chain(others).take(max).collect()
                };
            }
            let mut out = Map::new();
            for (key, item) in entries {
                if limit.keep_recipients && RECIPIENT_FIELD.is_match(&key) {
                    out.insert(key, item);
                } else {
                    let safe_key = clip(&key, limit.text.unwrap_or(usize::MAX));
                    out.insert(safe_key, shorten(&item, limit, depth + 1));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// The arguments as valid JSON that fits. Recipients are cut only when nothing else is left.
pub fn approval_details(args: Option<&Value>) -> ApprovalDetails {
    let Some(args) = args else {
        return ApprovalDetails {
            details: None,
            details_shortened: false,
            recipients_shortened: false,
        };
    };
    if args.is_null() {
        return ApprovalDetails {
            details: None,
            details_shortened: false,
            recipients_shortened: false,
        };
    }
    let value = shortest_secret_value(args);
    let full = value.to_string();
    for keep_recipients in [true, false] {
        for mut limit in LIMITS {
            limit.keep_recipients = keep_recipients;
            let details = shorten(&value, limit, 0).to_string();
            if details.chars().count() > DETAILS_CHARS {
                continue;
            }
            let changed = details != full;
            return ApprovalDetails {
                details: Some(details),
                details_shortened: changed,
                recipients_shortened: !keep_recipients,
            };
        }
    }
    ApprovalDetails {
        details: None,
        details_shortened: true,
        recipients_shortened: true,
    }
}
