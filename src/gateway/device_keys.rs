//! Device public keys: raw Ed25519 keys and signatures over approval challenges.
use base64::Engine;

/// A raw Ed25519 key (32 bytes) in base64; anything else is not a device key.
pub fn normalize_public_key(value: Option<&str>) -> Option<String> {
    let text = value?.trim();
    if text.is_empty() {
        return None;
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(text)
        .ok()?;
    (decoded.len() == 32).then(|| base64::engine::general_purpose::STANDARD.encode(decoded))
}

/// Ed25519 over the server challenge, in raw form: false for a missing or bad signature.
pub fn verify_signature(public_key: &str, challenge: &str, signature: &str) -> bool {
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    let Ok(raw_key) = base64::engine::general_purpose::STANDARD.decode(public_key) else {
        return false;
    };
    let Ok(bytes): Result<[u8; 32], _> = raw_key.try_into() else {
        return false;
    };
    let Ok(key) = VerifyingKey::from_bytes(&bytes) else {
        return false;
    };
    let Ok(raw_signature) = base64::engine::general_purpose::STANDARD.decode(signature.trim())
    else {
        return false;
    };
    let Ok(signature_bytes): Result<[u8; 64], _> = raw_signature.try_into() else {
        return false;
    };
    let signature = Signature::from_bytes(&signature_bytes);
    key.verify(challenge.as_bytes(), &signature).is_ok()
}
