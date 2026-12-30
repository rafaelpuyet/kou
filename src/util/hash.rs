//! The shared content hash: lowercase hex SHA-256.

/// Lowercase hex SHA-256 of UTF-8 text.
pub fn sha256_hex(text: &str) -> String {
    crate::update::sha256_hex(text.as_bytes())
}
