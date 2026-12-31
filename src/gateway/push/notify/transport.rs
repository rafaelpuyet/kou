//! Relay transport and envelope sealing boundaries for phone notifications.
use std::sync::Arc;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use futures_util::future::BoxFuture;
use hkdf::Hkdf;
use p256::ecdh::diffie_hellman;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::Sha256;

const INFO: &str = "kou-notify-v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelayIdentity {
    pub id: String,
    pub secret: String,
}

pub trait RelayTransport: Send + Sync {
    fn create_instance(&self) -> BoxFuture<'_, Result<RelayIdentity, String>>;
    fn put_device<'a>(
        &'a self,
        instance: &'a RelayIdentity,
        relay_device_id: &'a str,
        token: &'a str,
        public_key: &'a str,
    ) -> BoxFuture<'a, Result<(), String>>;
    fn delete_device<'a>(
        &'a self,
        instance: &'a RelayIdentity,
        relay_device_id: &'a str,
    ) -> BoxFuture<'a, Result<(), String>>;
    fn wake<'a>(
        &'a self,
        instance: &'a RelayIdentity,
        relay_device_id: &'a str,
        reference: &'a str,
        boxed: &'a str,
    ) -> BoxFuture<'a, Result<(), String>>;
}

pub trait Sealer: Send + Sync {
    fn seal(
        &self,
        recipient_public_key: &str,
        plaintext: &[u8],
        reference: &str,
    ) -> Result<String, String>;
}

/// The relay the product uses when no override is configured.
pub const DEFAULT_RELAY: &str = "https://relay.kouagent.dev";

pub struct RelayHttp {
    base: String,
}

impl RelayHttp {
    pub fn new(base: impl Into<String>) -> Self {
        RelayHttp {
            base: base.into().trim_end_matches('/').to_owned(),
        }
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(8))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    }
}

impl RelayTransport for RelayHttp {
    fn create_instance(&self) -> BoxFuture<'_, Result<RelayIdentity, String>> {
        Box::pin(async move {
            let response = Self::client()
                .post(format!("{}/v1/instances", self.base))
                .send()
                .await
                .map_err(|error| error.to_string())?;
            if !response.status().is_success() {
                return Err(format!("relay {}", response.status().as_u16()));
            }
            response.json().await.map_err(|error| error.to_string())
        })
    }

    fn put_device<'a>(
        &'a self,
        instance: &'a RelayIdentity,
        relay_device_id: &'a str,
        token: &'a str,
        public_key: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let response = Self::client()
                .put(format!(
                    "{}/v1/instances/{}/devices/{}",
                    self.base, instance.id, relay_device_id
                ))
                .bearer_auth(&instance.secret)
                .json(&serde_json::json!({ "token": token, "publicKey": public_key }))
                .send()
                .await
                .map_err(|error| error.to_string())?;
            if response.status().is_success() {
                Ok(())
            } else {
                Err(format!("relay {}", response.status().as_u16()))
            }
        })
    }

    fn delete_device<'a>(
        &'a self,
        instance: &'a RelayIdentity,
        relay_device_id: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let response = Self::client()
                .delete(format!(
                    "{}/v1/instances/{}/devices/{}",
                    self.base, instance.id, relay_device_id
                ))
                .bearer_auth(&instance.secret)
                .send()
                .await
                .map_err(|error| error.to_string())?;
            if response.status().is_success() {
                Ok(())
            } else {
                Err(format!("relay {}", response.status().as_u16()))
            }
        })
    }

    fn wake<'a>(
        &'a self,
        instance: &'a RelayIdentity,
        relay_device_id: &'a str,
        reference: &'a str,
        boxed: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let response = Self::client()
                .post(format!("{}/v1/instances/{}/wake", self.base, instance.id))
                .bearer_auth(&instance.secret)
                .json(&serde_json::json!({
                    "ref": reference,
                    "box": boxed,
                    "deviceIds": [relay_device_id],
                }))
                .send()
                .await
                .map_err(|error| error.to_string())?;
            if response.status().is_success() {
                Ok(())
            } else {
                Err(format!("relay {}", response.status().as_u16()))
            }
        })
    }
}

/// The instance's P-256 keypair, persisted as a JWK and an uncompressed public key.
pub struct InstanceKey(SecretKey);

impl InstanceKey {
    pub fn generate() -> Self {
        loop {
            let mut bytes = [0u8; 32];
            rand::rng().fill(&mut bytes);
            if let Ok(secret) = SecretKey::from_slice(&bytes) {
                return Self(secret);
            }
        }
    }

    pub fn from_jwk(value: &Value) -> Option<Self> {
        if value.get("kty")?.as_str()? != "EC" || value.get("crv")?.as_str()? != "P-256" {
            return None;
        }
        let decode = |key: &str| {
            let raw = value.get(key)?.as_str()?;
            base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(raw)
                .ok()
        };
        let secret = SecretKey::from_slice(&decode("d")?).ok()?;
        let point = secret.public_key().to_encoded_point(false);
        if decode("x").as_deref() != Some(point.x()?.as_slice())
            || decode("y").as_deref() != Some(point.y()?.as_slice())
        {
            return None;
        }
        Some(Self(secret))
    }

    pub fn to_jwk(&self) -> Value {
        let point = self.0.public_key().to_encoded_point(false);
        let encode = |bytes: &[u8]| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
        let mut jwk = Map::new();
        jwk.insert("kty".into(), Value::String("EC".into()));
        jwk.insert("crv".into(), Value::String("P-256".into()));
        jwk.insert("d".into(), Value::String(encode(&self.0.to_bytes())));
        jwk.insert(
            "x".into(),
            Value::String(encode(point.x().map(|x| x.as_slice()).unwrap_or(&[]))),
        );
        jwk.insert(
            "y".into(),
            Value::String(encode(point.y().map(|y| y.as_slice()).unwrap_or(&[]))),
        );
        Value::Object(jwk)
    }

    pub fn public_key(&self) -> String {
        let point = self.0.public_key().to_encoded_point(false);
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(point.as_bytes())
    }

    pub fn seal_with_iv(
        &self,
        recipient_public_key: &str,
        plaintext: &[u8],
        reference: &str,
        iv: &[u8; 12],
    ) -> Result<String, String> {
        let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(recipient_public_key)
            .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(recipient_public_key))
            .map_err(|_| "invalid recipient key".to_owned())?;
        let recipient =
            PublicKey::from_sec1_bytes(&raw).map_err(|_| "invalid recipient key".to_owned())?;
        let shared = diffie_hellman(self.0.to_nonzero_scalar(), recipient.as_affine());
        let hkdf = Hkdf::<Sha256>::new(Some(reference.as_bytes()), shared.raw_secret_bytes());
        let mut key = [0u8; 32];
        hkdf.expand(INFO.as_bytes(), &mut key)
            .map_err(|_| "key derivation failed".to_owned())?;
        let cipher =
            Aes256Gcm::new_from_slice(&key).map_err(|_| "cipher init failed".to_owned())?;
        let aad = format!("{INFO}:{reference}");
        let sealed = cipher
            .encrypt(
                Nonce::from_slice(iv),
                Payload {
                    msg: plaintext,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| "sealing failed".to_owned())?;
        let mut envelope = Vec::with_capacity(12 + sealed.len());
        envelope.extend_from_slice(iv);
        envelope.extend_from_slice(&sealed);
        Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(envelope))
    }

    pub fn seal(
        &self,
        recipient_public_key: &str,
        plaintext: &[u8],
        reference: &str,
    ) -> Result<String, String> {
        let mut iv = [0u8; 12];
        rand::rng().fill(&mut iv);
        self.seal_with_iv(recipient_public_key, plaintext, reference, &iv)
    }
}

pub struct P256Sealer {
    key: InstanceKey,
}

impl P256Sealer {
    pub fn new(key: InstanceKey) -> Self {
        P256Sealer { key }
    }
}

impl Sealer for P256Sealer {
    fn seal(
        &self,
        recipient_public_key: &str,
        plaintext: &[u8],
        reference: &str,
    ) -> Result<String, String> {
        self.key.seal(recipient_public_key, plaintext, reference)
    }
}

/// Validates an uncompressed P-256 point and returns its canonical base64url form.
pub fn normalize_public_key(value: &str) -> Option<String> {
    if value.len() < 80 {
        return None;
    }
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(value)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(value))
        .ok()?;
    if raw.len() != 65 || raw[0] != 4 {
        return None;
    }
    PublicKey::from_sec1_bytes(&raw).ok()?;
    Some(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw))
}

/// Test-boundary sealer: base64url of the plaintext payload.
pub struct PlainTestSealer;

impl Sealer for PlainTestSealer {
    fn seal(&self, _: &str, plaintext: &[u8], _: &str) -> Result<String, String> {
        use base64::Engine;
        Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(plaintext))
    }
}

pub type SharedTransport = Arc<dyn RelayTransport>;
pub type SharedSealer = Arc<dyn Sealer>;
