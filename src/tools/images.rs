//! Spills inline `data:image/...` payloads in tool results to scratch files.
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use base64::Engine as _;
use rand::Rng;
use regex::Regex;
use serde_json::{Map, Value, json};

const MIN_INLINE_CHARS: usize = 1024;
const MAX_SPILL_BYTES: usize = 5 * 1024 * 1024;
const UNSAVED_PLACEHOLDER: &str = "[image omitted: the image payload could not be saved]";

static DATA_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^data:image/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$")
        .expect("data url pattern")
});

fn extension_for(subtype: &str) -> String {
    let lower = subtype.to_lowercase();
    if lower == "jpeg" {
        return "jpg".to_owned();
    }
    if lower == "svg+xml" {
        return "svg".to_owned();
    }
    let cleaned: String = lower
        .chars()
        .filter(|character| character.is_ascii_lowercase() || character.is_ascii_digit())
        .collect();
    if cleaned.is_empty() {
        "bin".to_owned()
    } else {
        cleaned
    }
}

fn spill(data_dir: &Path, subtype: &str, base64_text: &str) -> Result<Value, ()> {
    let compact: String = base64_text
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| ())?;
    let dir = data_dir.join("scratch").join("images");
    fs::create_dir_all(&dir).map_err(|_| ())?;
    let random: String = {
        let mut rng = rand::rng();
        const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
        (0..6)
            .map(|_| CHARS[rng.random_range(0..CHARS.len())] as char)
            .collect()
    };
    let stamp = chrono::Utc::now().timestamp_millis();
    let name = format!("img-{stamp}-{random}.{}", extension_for(subtype));
    let path = dir.join(name);
    fs::write(&path, &bytes).map_err(|_| ())?;
    Ok(json!({
        "savedTo": path.to_string_lossy(),
        "bytes": bytes.len(),
    }))
}

fn walk(data_dir: &Path, value: &Value) -> Value {
    match value {
        Value::String(text) => {
            if text.chars().count() < MIN_INLINE_CHARS {
                return value.clone();
            }
            let Some(captures) = DATA_URL.captures(text) else {
                return value.clone();
            };
            let subtype = captures.get(1).map(|value| value.as_str()).unwrap_or("png");
            let base64_text = captures.get(2).map(|value| value.as_str()).unwrap_or("");
            let compact_len = base64_text
                .chars()
                .filter(|character| !character.is_whitespace())
                .count();
            let estimated = compact_len * 3 / 4;
            if estimated > MAX_SPILL_BYTES {
                return Value::String(format!(
                    "[image omitted: ~{estimated} bytes exceeds {MAX_SPILL_BYTES}]"
                ));
            }
            spill(data_dir, subtype, base64_text)
                .unwrap_or_else(|_| Value::String(UNSAVED_PLACEHOLDER.to_owned()))
        }
        Value::Array(items) => {
            Value::Array(items.iter().map(|item| walk(data_dir, item)).collect())
        }
        Value::Object(record) => {
            let mut out = Map::new();
            for (key, item) in record {
                out.insert(key.clone(), walk(data_dir, item));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Deep-walks a tool result, spilling inline image data URLs to files. Never panics.
pub fn materialize_images(data_dir: &Path, value: Value) -> Value {
    walk(data_dir, &value)
}
