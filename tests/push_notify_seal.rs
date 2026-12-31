//! Phone notifications are sealed with the instance key and can be opened by the phone key.
#[path = "gateway_support.rs"]
mod support;

use std::sync::Arc;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use hkdf::Hkdf;
use kou::gateway::push::notify::transport::{InstanceKey, P256Sealer};
use kou::gateway::push::notify::{NotifyService, valid_public_key};
use p256::ecdh::diffie_hellman;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use serde_json::Value;
use sha2::{Digest, Sha256};
use support::{FakeRelay, RelayCall, new_rig};

const INSTANCE_JWK: &str = r#"{
  "kty": "EC",
  "crv": "P-256",
  "d": "ya-p2EW6dRZrXCFXZ7HWk05Qw9s26JsSe4piKxIPZyE",
  "x": "YP7UuiVanTHJYet0xjVtaMBJuJI7Yfps5mliLmDyn7Y",
  "y": "eQP-EAi4vJmkGunpVii8ZPLxsgwtfp9Rd6PClNRGIpk"
}"#;
const INSTANCE_PUBLIC: &str =
    "BGD-1LolWp0xyWHrdMY1bWjASbiSO2H6bOZpYi5g8p-2eQP-EAi4vJmkGunpVii8ZPLxsgwtfp9Rd6PClNRGIpk";
const PHONE_PUBLIC: &str =
    "BPfToK1FpXjXzmEhRCWbYUaJ2BEyCzqBBJx2f-JFpV32kTzJn7wZapJwcjQ5pWYk_Wi3C0SjJLM3pCaKSm630W4";
const REF: &str = "ref-test-1";
const INFO: &str = "kou-notify-v1";

fn b64(value: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value)
}

#[test]
fn envelope_layout_matches_the_client_contract() {
    let key = InstanceKey::from_jwk(&serde_json::from_str(INSTANCE_JWK).unwrap()).unwrap();
    assert_eq!(key.public_key(), INSTANCE_PUBLIC);
    let plaintext =
        br#"{"title":"kou","body":"hello","kind":"message","eventId":7,"at":1700000000000}"#;
    let iv = [0u8, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    let sealed = key.seal_with_iv(PHONE_PUBLIC, plaintext, REF, &iv).unwrap();
    assert_eq!(
        sealed,
        "AAECAwQFBgcICQoL4yNOdWNUw0bBr5-EIVZ2ytip38E0igeUJDlz7z09Mkd36ikh9f17JUTEYxih5QbQdb9BKd2YK-lk3sWOiogsOFaAlf7N7SjsViaMqA1YT4UAIMnSytq8zGJxvQ8TkA"
    );
    assert!(valid_public_key(PHONE_PUBLIC).is_some());
    let mut off_curve = [0u8; 65];
    off_curve[0] = 4;
    off_curve[64] = 9;
    assert!(valid_public_key(&b64(&off_curve)).is_none());
}

#[tokio::test]
async fn notify_service_creates_a_real_key_and_keeps_it_across_runs() {
    let rig = new_rig(None, None);
    let first = NotifyService::new(
        rig.dir.path(),
        rig.state.devices.clone(),
        "http://relay.test",
    );
    let public = first.public_key();
    assert!(valid_public_key(&public).is_some());
    let stored: Value = serde_json::from_str(
        &std::fs::read_to_string(rig.dir.path().join("push/notify.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(stored["publicKey"], public);
    assert_eq!(stored["privateJwk"]["kty"], "EC");
    assert_eq!(stored["privateJwk"]["crv"], "P-256");
    let second = NotifyService::new(
        rig.dir.path(),
        rig.state.devices.clone(),
        "http://relay.test",
    );
    assert_eq!(second.public_key(), public);
}

#[tokio::test]
async fn sealed_wake_opens_with_the_phone_private_key() {
    let rig = new_rig(None, None);
    let relay = FakeRelay::new();
    let key = InstanceKey::from_jwk(&serde_json::from_str(INSTANCE_JWK).unwrap()).unwrap();
    std::fs::create_dir_all(rig.dir.path().join("push")).unwrap();
    std::fs::write(
        rig.dir.path().join("push/notify.json"),
        format!(r#"{{"privateJwk":{INSTANCE_JWK},"publicKey":"{INSTANCE_PUBLIC}"}}"#),
    )
    .unwrap();
    let service = Arc::new(NotifyService::with_transport(
        rig.dir.path(),
        rig.state.devices.clone(),
        "http://relay.test",
        relay.clone(),
        Arc::new(P256Sealer::new(key)),
    ));
    assert!(service.register(&rig.token, "fcm-1", PHONE_PUBLIC).await);
    service
        .notify("Sealed body", 9, "message", &serde_json::Map::new(), None)
        .await;
    let (reference, boxed) = relay
        .calls()
        .into_iter()
        .find_map(|call| match call {
            RelayCall::Wake {
                reference, boxed, ..
            } => Some((reference, boxed)),
            _ => None,
        })
        .expect("wake sent");
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(boxed)
        .unwrap();
    let phone_secret = SecretKey::from_slice(&Sha256::digest(b"phone-key")).unwrap();
    let instance_public = PublicKey::from_sec1_bytes(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(service.public_key())
            .unwrap(),
    )
    .unwrap();
    let shared = diffie_hellman(
        phone_secret.to_nonzero_scalar(),
        instance_public.as_affine(),
    );
    let hkdf = Hkdf::<Sha256>::new(Some(reference.as_bytes()), shared.raw_secret_bytes());
    let mut key = [0u8; 32];
    hkdf.expand(INFO.as_bytes(), &mut key).unwrap();
    let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
    let aad = format!("{INFO}:{reference}");
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&raw[..12]),
            Payload {
                msg: &raw[12..],
                aad: aad.as_bytes(),
            },
        )
        .unwrap();
    let payload: Value = serde_json::from_slice(&plaintext).unwrap();
    assert_eq!(payload["title"], "kou");
    assert_eq!(payload["body"], "Sealed body");
    assert_eq!(payload["eventId"], 9);
    assert_eq!(
        b64(instance_public.to_encoded_point(false).as_bytes()),
        service.public_key()
    );
}
