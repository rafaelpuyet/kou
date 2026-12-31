// Verifies the Ed25519 signature of the release manifest. The public key is embedded here;
// the private key lives only in the release workflow secret and never in the repository.
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use kou_protocol::UpdateManifest;
use serde_json::Value;

use super::ordered_json::OrderedJson;

pub const UPDATE_PUBLIC_KEY: &str = "9Gs8/SglZhtmk3SJQ8Z/0Owsaeyl9WbbM7rIYqY0zFg=";

fn verifying_key(public_key_base64: &str) -> Option<VerifyingKey> {
    let bytes = STANDARD.decode(public_key_base64.trim()).ok()?;
    let bytes: [u8; 32] = bytes.try_into().ok()?;
    VerifyingKey::from_bytes(&bytes).ok()
}

fn decode_signature(signature: &str) -> Option<Signature> {
    let bytes = STANDARD.decode(signature.trim()).ok()?;
    Signature::from_slice(&bytes).ok()
}

fn verify_payload(key: &VerifyingKey, signature: &Signature, payload: &[u8]) -> bool {
    key.verify(payload, signature).is_ok()
}

/// Verifies `signature` (base64) over the manifest without its `signature` field.
pub fn verify_manifest_signature(manifest: &Value, public_key_base64: &str) -> bool {
    let Some(signature) = manifest
        .get("signature")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    else {
        return false;
    };
    let (Some(key), Some(signature), Some(payload)) = (
        verifying_key(public_key_base64),
        decode_signature(signature),
        UpdateManifest::signed_payload(manifest),
    ) else {
        return false;
    };
    verify_payload(&key, &signature, &payload)
}

pub fn verify_manifest_signature_default(manifest: &Value) -> bool {
    verify_manifest_signature(manifest, UPDATE_PUBLIC_KEY)
}

/// Verifies a manifest as published, preserving field order in the signed payload. Falls back
/// to the canonical field order for manifests signed from the shared protocol helper.
pub fn verify_manifest_signature_bytes(raw: &[u8], public_key_base64: &str) -> bool {
    let Some(key) = verifying_key(public_key_base64) else {
        return false;
    };
    let Ok(ordered) = OrderedJson::parse(raw) else {
        return false;
    };
    let Some(signature) = ordered
        .get("signature")
        .and_then(OrderedJson::as_str)
        .filter(|value| !value.is_empty())
    else {
        return false;
    };
    let Some(signature) = decode_signature(signature) else {
        return false;
    };
    if let Some(mut entries) = ordered.clone().into_entries() {
        entries.retain(|(key, _)| key != "signature");
        let payload = OrderedJson::Object(entries).to_json_string();
        if verify_payload(&key, &signature, payload.as_bytes()) {
            return true;
        }
    }
    let Ok(value) = serde_json::from_slice::<Value>(raw) else {
        return false;
    };
    UpdateManifest::signed_payload(&value)
        .is_some_and(|payload| verify_payload(&key, &signature, &payload))
}

pub(crate) fn verify_published_manifest(raw: &[u8], public_key_base64: Option<&str>) -> bool {
    verify_manifest_signature_bytes(raw, public_key_base64.unwrap_or(UPDATE_PUBLIC_KEY))
}
