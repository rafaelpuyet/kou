//! Environment handling: `.env` loading without overriding present variables, a process
//! environment snapshot, and the startup `KOU_PROVIDERS` list.
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use crate::llm::keyed_providers::{KeyedProvider, KeyedProviderInput, set_keyed_provider};

use super::logger;

pub const KOU_PROVIDERS_ENV: &str = "KOU_PROVIDERS";

/// Raw process environment, matching the injectable environment seam.
pub fn process_env() -> BTreeMap<String, String> {
    std::env::vars().collect()
}

/// Raw value of one environment variable.
pub fn env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// Trimmed value of one environment variable, empty when absent.
pub fn env_trimmed(name: &str) -> String {
    env(name)
        .map(|value| value.trim().to_owned())
        .unwrap_or_default()
}

fn parse_quoted(
    after_quote: &str,
    quote: char,
    lines: &mut impl Iterator<Item = String>,
) -> String {
    let mut body = after_quote.to_owned();
    let close = loop {
        let mut found = None;
        let mut escaped = false;
        for (index, ch) in body.char_indices() {
            if quote == '"' && escaped {
                escaped = false;
                continue;
            }
            if quote == '"' && ch == '\\' {
                escaped = true;
                continue;
            }
            if ch == quote {
                found = Some(index);
                break;
            }
        }
        if let Some(index) = found {
            break index;
        }
        match lines.next() {
            Some(next) => {
                body.push('\n');
                body.push_str(&next);
            }
            None => break body.len(),
        }
    };
    let raw = &body[..close];
    if quote == '\'' {
        raw.to_owned()
    } else {
        unescape_double(raw)
    }
}

fn unescape_double(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some('t') => out.push('\t'),
            Some('"') => out.push('"'),
            Some('\\') => out.push('\\'),
            Some(other) => out.push(other),
            None => out.push('\\'),
        }
    }
    out
}

/// Parses `.env` content: comments, blank lines, optional `export`, single/double quotes.
pub fn parse_dotenv(content: &str) -> Vec<(String, String)> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut out = Vec::new();
    let mut lines = content
        .lines()
        .map(|line| line.strip_suffix('\r').unwrap_or(line).to_owned());
    while let Some(raw_line) = lines.next() {
        let line = raw_line.trim_start();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line
            .strip_prefix("export")
            .filter(|rest| rest.starts_with(char::is_whitespace))
            .map(str::trim_start)
            .unwrap_or(line);
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let value = value.trim_start();
        let parsed = if let Some(rest) = value.strip_prefix('"') {
            parse_quoted(rest, '"', &mut lines)
        } else if let Some(rest) = value.strip_prefix('\'') {
            parse_quoted(rest, '\'', &mut lines)
        } else {
            let without_comment = value
                .find('#')
                .map(|index| &value[..index])
                .unwrap_or(value);
            without_comment.trim_end().to_owned()
        };
        out.push((key.to_owned(), parsed));
    }
    out
}

/// Loads `<cwd>/.env`; variables already present in the process environment are kept.
pub fn load_dotenv(cwd: &Path) -> Vec<(String, String)> {
    let Ok(content) = fs::read_to_string(cwd.join(".env")) else {
        return Vec::new();
    };
    let mut loaded = Vec::new();
    for (key, value) in parse_dotenv(&content) {
        if std::env::var_os(&key).is_some() {
            continue;
        }
        // SAFETY: called at startup before the runtime reads the environment concurrently.
        unsafe { std::env::set_var(&key, &value) };
        loaded.push((key, value));
    }
    loaded
}

fn provider_input(value: serde_json::Value) -> Result<KeyedProvider, String> {
    let input: KeyedProviderInput =
        serde_json::from_value(value).map_err(|_| "the provider is not valid".to_owned())?;
    set_keyed_provider(input)
}

/// Parses a `KOU_PROVIDERS` JSON list into the in-memory keyed provider registry.
pub fn keyed_providers_from_raw(raw: Option<&str>) -> Vec<KeyedProvider> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    if raw.trim().is_empty() {
        return Vec::new();
    }
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str::<serde_json::Value>(raw) else {
        logger::warn("[providers] KOU_PROVIDERS is not a JSON array and was ignored");
        return Vec::new();
    };
    let mut out = Vec::new();
    for (index, item) in items.into_iter().enumerate() {
        match provider_input(item) {
            Ok(provider) => out.push(provider),
            Err(error) => logger::warn(format!(
                "[providers] KOU_PROVIDERS item {} was ignored: {error}",
                index + 1
            )),
        }
    }
    out
}

/// Takes `KOU_PROVIDERS` out of the environment so no child process inherits the keys.
pub fn take_keyed_providers_from_env() -> Vec<KeyedProvider> {
    let raw = std::env::var(KOU_PROVIDERS_ENV).ok();
    // SAFETY: startup path before child processes are spawned.
    unsafe { std::env::remove_var(KOU_PROVIDERS_ENV) };
    keyed_providers_from_raw(raw.as_deref())
}

/// Alias of [`take_keyed_providers_from_env`] matching the bare parsing entry point.
pub fn keyed_providers_from_env() -> Vec<KeyedProvider> {
    take_keyed_providers_from_env()
}
