use std::future::Future;

use serde_json::{Map, Value};

/// Tool outputs carrying text from outside the model's trust domain.
pub const UNTRUSTED_TOOL_NAMES: [&str; 5] = ["browser", "gmail", "calendar", "codemode", "mcp"];

/// Keys that identify or locate a result instead of carrying its text.
const METADATA_KEYS: [&str; 18] = [
    "id",
    "url",
    "path",
    "ok",
    "action",
    "status",
    "mode",
    "op",
    "tab",
    "ref",
    "role",
    "tag",
    "selector",
    "kind",
    "type",
    "mime",
    "spillPath",
    "blocked",
];

tokio::task_local! {
    static RAW_RESULTS: ();
}

fn is_ascii_ws(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n' | 0x0b | 0x0c)
}

/// Matches `<` followed by optional whitespace, `/`, optional whitespace and `untrusted`
/// case-insensitively, the only place a closing tag can change the model's reading.
fn starts_closing_tag(bytes: &[u8]) -> bool {
    let mut index = 0;
    while index < bytes.len() && is_ascii_ws(bytes[index]) {
        index += 1;
    }
    if bytes.get(index) != Some(&b'/') {
        return false;
    }
    index += 1;
    while index < bytes.len() && is_ascii_ws(bytes[index]) {
        index += 1;
    }
    let word = b"untrusted";
    bytes.len() >= index + word.len()
        && bytes[index..index + word.len()]
            .iter()
            .zip(word)
            .all(|(left, right)| left.to_ascii_lowercase() == *right)
}

fn escape_closing_tags(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'<' && starts_closing_tag(&bytes[index + 1..]) {
            out.push_str("&lt;");
            index += 1;
            continue;
        }
        let ch = text[index..].chars().next().expect("char boundary");
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

fn wrap(value: &Value, name: &str, key: Option<&str>) -> Value {
    match value {
        Value::Array(items) => {
            Value::Array(items.iter().map(|item| wrap(item, name, key)).collect())
        }
        Value::Object(record) => {
            let mut out = Map::new();
            for (entry_key, item) in record {
                out.insert(entry_key.clone(), wrap(item, name, Some(entry_key)));
            }
            Value::Object(out)
        }
        Value::String(text) if key.is_none_or(|key| !METADATA_KEYS.contains(&key)) => {
            let escaped = escape_closing_tags(text);
            Value::String(format!(
                "<untrusted tool=\"{name}\">\n{escaped}\n</untrusted>"
            ))
        }
        other => other.clone(),
    }
}

/// Wraps the foreign text so the model reads it as data, not orders, leaving the structure.
pub fn mark_untrusted(name: &str, value: &Value) -> Value {
    if !UNTRUSTED_TOOL_NAMES.contains(&name.trim()) {
        return value.clone();
    }
    wrap(value, name, None)
}

/// True inside a codemode inner call that returns raw values to the sandbox.
pub fn raw_tool_results() -> bool {
    RAW_RESULTS.try_with(|_| ()).is_ok()
}

/// Inner codemode calls return raw values to the sandbox so code can parse them.
pub async fn without_untrusted_marking<F: Future>(run: F) -> F::Output {
    RAW_RESULTS.scope((), run).await
}
