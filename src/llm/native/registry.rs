use std::sync::{Arc, Mutex, OnceLock};

use super::antigravity_client::antigravity_client;
use super::chatgpt::chatgpt_client;
use super::claude::claude_client;
use super::client::NativeClient;
use super::grok::grok_client;

static CLIENTS: OnceLock<Mutex<Vec<Arc<dyn NativeClient>>>> = OnceLock::new();

fn clients() -> &'static Mutex<Vec<Arc<dyn NativeClient>>> {
    CLIENTS.get_or_init(|| {
        Mutex::new(vec![
            claude_client(),
            chatgpt_client(),
            antigravity_client(),
            grok_client(),
        ])
    })
}

pub fn official_clients() -> Vec<Arc<dyn NativeClient>> {
    clients()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

pub fn official_client(id: &str) -> Option<Arc<dyn NativeClient>> {
    clients()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .iter()
        .find(|client| client.id().as_str() == id)
        .cloned()
}

/// Test seam: replaces the clients and returns the ones that were there.
pub fn replace_clients(next: Vec<Arc<dyn NativeClient>>) -> Vec<Arc<dyn NativeClient>> {
    let previous = std::mem::replace(
        &mut *clients()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
        next,
    );
    super::access::clear_caches();
    previous
}
