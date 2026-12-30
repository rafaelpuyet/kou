//! Stable gateway session identities: one per logical context, derived from the account key so
//! each context keeps its prefix cache while accounts stay apart.
use std::collections::BTreeMap;
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rand::Rng;
use sha2::{Digest, Sha256};

const BASE62: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

static RELAY_SEQUENCE: LazyLock<Mutex<(u64, u64)>> = LazyLock::new(|| Mutex::new((0, 0)));
static DIRECT_SESSION: LazyLock<Mutex<BTreeMap<String, String>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));
static RELAY_CLOCK: LazyLock<u64> = LazyLock::new(now_ms);

tokio::task_local! {
    static PROVIDER_SESSION_KEY: Option<String>;
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

pub async fn with_provider_session_key<F, T>(key: impl Into<String>, future: F) -> T
where
    F: std::future::Future<Output = T>,
{
    PROVIDER_SESSION_KEY.scope(Some(key.into()), future).await
}

pub fn current_provider_session_key() -> Option<String> {
    if let Some(key) = PROVIDER_SESSION_KEY
        .try_with(|value| value.clone())
        .ok()
        .flatten()
        .filter(|key| !key.trim().is_empty())
    {
        return Some(key);
    }
    crate::tools::current_run_scope()
        .and_then(|scope| scope.provider_session_key)
        .map(|key| key.trim().to_owned())
        .filter(|key| !key.is_empty())
}

fn format_relay_id(stamp: u64, bytes: &[u8]) -> String {
    let inverted = !stamp;
    let mut out = String::from("ses_");
    for index in 0..6u32 {
        let shift = 40 - 8 * index;
        let byte = ((inverted >> shift) & 0xff) as u8;
        out.push_str(&format!("{byte:02x}"));
    }
    for byte in bytes.iter().take(14) {
        out.push(BASE62[(*byte as usize) % 62] as char);
    }
    out
}

/// `ses_` + 12 hex of the inverted timestamp + 14 base62 characters.
pub fn relay_session_id(now: u64) -> String {
    let sequence = match RELAY_SEQUENCE.lock() {
        Ok(mut state) => {
            if state.0 != now {
                *state = (now, 0);
            }
            state.1 += 1;
            state.1
        }
        Err(_) => 1,
    };
    let stamp = now.saturating_mul(0x1000).saturating_add(sequence);
    let mut bytes = [0u8; 14];
    rand::rng().fill(&mut bytes);
    format_relay_id(stamp, &bytes)
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        let digest = Sha256::digest(key);
        block[..32].copy_from_slice(&digest);
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner_pad = [0x36u8; 64];
    let mut outer_pad = [0x5cu8; 64];
    for index in 0..64 {
        inner_pad[index] ^= block[index];
        outer_pad[index] ^= block[index];
    }
    let mut inner = Sha256::new();
    inner.update(inner_pad);
    inner.update(data);
    let inner_digest = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(outer_pad);
    outer.update(inner_digest);
    outer.finalize().into()
}

pub(crate) fn relay_session_for(key: &str, credential: &str) -> String {
    let digest = hmac_sha256(credential.as_bytes(), key.as_bytes());
    let stamp = (*RELAY_CLOCK).saturating_mul(0x1000).saturating_add(1);
    format_relay_id(stamp, &digest[4..18])
}

pub(crate) fn direct_session(base_url: &str, auth: &str) -> String {
    let cache_key = format!("{base_url}\n{auth}");
    if let Ok(mut cache) = DIRECT_SESSION.lock() {
        if let Some(existing) = cache.get(&cache_key) {
            return existing.clone();
        }
        let session = relay_session_id(now_ms());
        cache.insert(cache_key, session.clone());
        return session;
    }
    relay_session_id(now_ms())
}
