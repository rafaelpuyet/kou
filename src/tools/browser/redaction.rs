pub const MASKED: &str = "••••";

fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let ch = byte as char;
        if ch.is_ascii_alphanumeric() || "-_.!~*'()".contains(ch) {
            out.push(ch);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn encode_form_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let ch = byte as char;
        if byte == b' ' {
            out.push('+');
        } else if ch.is_ascii_alphanumeric() || "*-._".contains(ch) {
            out.push(ch);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// A value can come back grouped (`4111 1111…`), bare or encoded in a URL; all must be caught.
pub fn secret_variants(value: &str) -> Vec<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut variants = Vec::new();
    let mut add = |text: String| {
        if !text.is_empty() && !variants.contains(&text) {
            variants.push(text);
        }
    };
    add(trimmed.to_owned());
    add(encode_uri_component(trimmed));
    add(encode_form_component(trimmed));
    let digits: String = trimmed.chars().filter(char::is_ascii_digit).collect();
    if digits.chars().count() >= 4 {
        add(digits.clone());
        let chars: Vec<char> = digits.chars().collect();
        let grouped: String = chars
            .chunks(4)
            .map(|chunk| chunk.iter().collect::<String>())
            .collect::<Vec<_>>()
            .join(" ");
        add(grouped.trim().to_owned());
    }
    variants
}

fn short_digits(secret: &str) -> bool {
    let count = secret.chars().count();
    (1..=4).contains(&count) && secret.chars().all(|ch| ch.is_ascii_digit())
}

fn guarded(secret: &str) -> bool {
    short_digits(secret)
}

fn find_from(text: &str, secret: &str, from: usize) -> Option<usize> {
    if secret.is_empty() {
        return None;
    }
    let bytes = text.as_bytes();
    let needle = secret.as_bytes();
    let mut start = from;
    while start + needle.len() <= bytes.len() {
        let rel = text[start..].find(secret)?;
        let pos = start + rel;
        if !guarded(secret) {
            return Some(pos);
        }
        let before_ok = pos == 0 || !bytes[pos - 1].is_ascii_digit();
        let end = pos + needle.len();
        let after_ok = end >= bytes.len() || !bytes[end].is_ascii_digit();
        if before_ok && after_ok {
            return Some(pos);
        }
        let next = text[pos..].chars().next().map(char::len_utf8).unwrap_or(1);
        start = pos + next;
    }
    None
}

fn has_literal(text: &str, secret: &str) -> bool {
    find_from(text, secret, 0).is_some()
}

fn replace_literal(text: &str, secret: &str, replacement: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    let mut search = 0;
    while let Some(found) = find_from(text, secret, search) {
        out.push_str(&text[cursor..found]);
        out.push_str(replacement);
        cursor = found + secret.len();
        search = cursor;
    }
    out.push_str(&text[cursor..]);
    out
}

fn squash(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|ch| ch.is_alphanumeric())
        .collect()
}

pub fn contains_secret(text: &str, secrets: &[String]) -> bool {
    let bare = squash(text);
    for secret in secrets {
        if has_literal(text, secret) {
            return true;
        }
        let bare_secret = squash(secret);
        if bare_secret.chars().count() >= 6 && bare.contains(&bare_secret) {
            return true;
        }
    }
    false
}

pub fn redact_secrets(text: &str, secrets: &[String]) -> String {
    let mut ordered: Vec<&String> = secrets.iter().collect();
    // Longest first: masking a short value inside a card number would leave the rest readable.
    ordered.sort_by_key(|secret| std::cmp::Reverse(secret.chars().count()));
    let mut out = text.to_owned();
    for secret in ordered {
        if secret.is_empty() {
            continue;
        }
        out = replace_literal(&out, secret, MASKED);
    }
    out
}
