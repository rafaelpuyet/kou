use sha2::{Digest, Sha256};

use super::ordered_json::OrderedJson;

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Hash of the locked dependencies. The product version is left out: a release that only bumps
/// it needs no reinstall.
pub fn lock_hash(content: &str) -> String {
    let Ok(OrderedJson::Object(mut entries)) = OrderedJson::parse(content.as_bytes()) else {
        return sha256_hex(content.as_bytes());
    };
    entries.retain(|(key, _)| key != "version");
    if let Some((_, OrderedJson::Object(packages))) =
        entries.iter_mut().find(|(key, _)| key == "packages")
        && let Some((_, OrderedJson::Object(root))) =
            packages.iter_mut().find(|(key, _)| key.is_empty())
    {
        root.retain(|(key, _)| key != "version");
    }
    let normalized = OrderedJson::Object(entries).to_json_string();
    sha256_hex(normalized.as_bytes())
}
