use std::sync::Arc;
use std::time::{Duration, Instant};

use super::super::client::{NativeClient, NativeLimits, NativeModel, NativeStatus};
use super::{AccessState, access};

const QUERY_TIMEOUT_MS: u64 = 10_000;
const STATUS_TTL_MS: u64 = 15_000;
const MODELS_TTL_MS: u64 = 60_000;
const LIMITS_TTL_MS: u64 = 60_000;
fn cache_key(op: &str, client: &dyn NativeClient, ptr: usize) -> String {
    format!("{op}:{}:{ptr:x}", client.id().as_str())
}

fn cached<T: Clone>(
    get: impl FnOnce(&AccessState) -> Option<(Instant, T)>,
    ttl_ms: u64,
) -> Option<T> {
    let state = access()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (at, value) = get(&state)?;
    (at.elapsed() < Duration::from_millis(ttl_ms)).then_some(value)
}

pub async fn client_status(client: &Arc<dyn NativeClient>, fresh: bool) -> NativeStatus {
    let ptr = Arc::as_ptr(client) as *const () as usize;
    let key = cache_key("status", client.as_ref(), ptr);
    if !fresh
        && let Some(value) = cached(
            |state| {
                state
                    .status
                    .get(&key)
                    .map(|(at, value)| (*at, value.clone()))
            },
            STATUS_TTL_MS,
        )
    {
        return value;
    }
    let result =
        tokio::time::timeout(Duration::from_millis(QUERY_TIMEOUT_MS), client.status()).await;
    let succeeded = result.is_ok();
    let status = result.unwrap_or_default();
    if succeeded {
        let mut state = access()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.status.insert(key, (Instant::now(), status.clone()));
    }
    status
}

pub async fn client_limits(client: &Arc<dyn NativeClient>) -> Option<NativeLimits> {
    let ptr = Arc::as_ptr(client) as *const () as usize;
    let key = cache_key("limits", client.as_ref(), ptr);
    if let Some(value) = cached(
        |state| {
            state
                .limits
                .get(&key)
                .map(|(at, value)| (*at, value.clone()))
        },
        LIMITS_TTL_MS,
    ) {
        return Some(value);
    }
    let result =
        tokio::time::timeout(Duration::from_millis(QUERY_TIMEOUT_MS), client.limits()).await;
    match result {
        Ok(Ok(value)) => {
            let mut state = access()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.limits.insert(key, (Instant::now(), value.clone()));
            Some(value)
        }
        _ => None,
    }
}

pub async fn client_models(client: &Arc<dyn NativeClient>) -> Option<Vec<NativeModel>> {
    let ptr = Arc::as_ptr(client) as *const () as usize;
    let key = cache_key("models", client.as_ref(), ptr);
    if let Some(value) = cached(
        |state| {
            state
                .models
                .get(&key)
                .map(|(at, value)| (*at, value.clone()))
        },
        MODELS_TTL_MS,
    ) {
        return Some(value);
    }
    let result =
        tokio::time::timeout(Duration::from_millis(QUERY_TIMEOUT_MS), client.models()).await;
    match result {
        Ok(Ok(value)) => {
            let mut state = access()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.models.insert(key, (Instant::now(), value.clone()));
            Some(value)
        }
        _ => None,
    }
}
