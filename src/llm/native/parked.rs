//! Clients that keep a chat open between its messages: a new conversation would send all of it again without cache.
use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use sha2::{Digest, Sha256};

use super::client::{NativeClientId, NativeSession};
use crate::llm::messages::{ChatMessage, ToolCall, ToolDefinition};
use crate::llm::relay_session::current_provider_session_key;

const IDLE_MS: u64 = 30 * 60_000;
/// An idle client can hold some 300 MB.
const MAX_OPEN: usize = 2;
const CHAT: &str = "chat:";

#[derive(Debug, Clone, Default)]
pub struct Said {
    pub text: String,
    pub calls: Vec<ToolCall>,
}

/// An open client, what it was asked last and what it answered.
#[derive(Clone)]
pub struct Held {
    pub session: Arc<dyn NativeSession>,
    pub prompt: Vec<ChatMessage>,
    pub tools: Vec<ToolDefinition>,
    pub said: Said,
    /// The person cut it: the history may not have what it was answering.
    pub cut: bool,
    pub client: NativeClientId,
    pub model: String,
    pub system: String,
    pub session_key: Option<String>,
    pub at: Instant,
}

struct WaitingEntry {
    place: Option<String>,
    held: Held,
}

struct ParkedEntry {
    held: Held,
    seq: u64,
}

struct Store {
    waiting: Vec<WaitingEntry>,
    parked: BTreeMap<String, ParkedEntry>,
    seq: u64,
}

mod matching;
use matching::{results_for, resume_held};

static STORE: LazyLock<Mutex<Store>> = LazyLock::new(|| {
    Mutex::new(Store {
        waiting: Vec::new(),
        parked: BTreeMap::new(),
        seq: 0,
    })
});

fn lock() -> std::sync::MutexGuard<'static, Store> {
    STORE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn expired(at: Instant) -> bool {
    at.elapsed() > Duration::from_millis(IDLE_MS)
}

/// Names a logical conversation with one model, prompt and tools. Undefined for a loose call.
pub fn place_of(
    client: NativeClientId,
    model: &str,
    system: &str,
    tools: &[ToolDefinition],
    reasoning: Option<&str>,
) -> Option<String> {
    let key = current_provider_session_key()?;
    let identity = json!([key, client.as_str(), model, system, tools, reasoning]);
    let digest = Sha256::digest(identity.to_string().as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    let prefix = if key.starts_with(CHAT) { CHAT } else { "" };
    Some(format!("{prefix}{hex}"))
}

fn take_parked(place: &str, to_close: &mut Vec<Arc<dyn NativeSession>>) -> Option<Held> {
    let mut store = lock();
    store.parked.retain(|_, entry| {
        if expired(entry.held.at) {
            to_close.push(entry.held.session.clone());
            false
        } else {
            true
        }
    });
    store.parked.remove(place).map(|entry| entry.held)
}

fn prune_waiting(store: &mut Store, to_close: &mut Vec<Arc<dyn NativeSession>>) {
    store.waiting.retain(|entry| {
        if expired(entry.held.at) {
            to_close.push(entry.held.session.clone());
            false
        } else {
            true
        }
    });
}

fn close_all(sessions: Vec<Arc<dyn NativeSession>>) {
    for session in sessions {
        session.close();
    }
}

/// Only a chat comes back with more. False when there is nothing to wait for.
pub fn park(place: Option<String>, held: Held) -> bool {
    let Some(place) = place.filter(|place| place.starts_with(CHAT)) else {
        return false;
    };
    if !held.session.can_resume() {
        return false;
    }
    let mut to_close = Vec::new();
    {
        let mut store = lock();
        if let Some(old) = store.parked.remove(&place) {
            to_close.push(old.held.session.clone());
        }
        store.parked.retain(|_, entry| {
            if expired(entry.held.at) {
                to_close.push(entry.held.session.clone());
                false
            } else {
                true
            }
        });
        store.seq += 1;
        let seq = store.seq;
        store.parked.insert(place, ParkedEntry { held, seq });
        while store.parked.len() > MAX_OPEN {
            let oldest = store
                .parked
                .iter()
                .min_by_key(|(_, entry)| entry.seq)
                .map(|(key, _)| key.clone());
            let Some(oldest) = oldest else { break };
            if let Some(gone) = store.parked.remove(&oldest) {
                to_close.push(gone.held.session);
            }
        }
    }
    close_all(to_close);
    true
}

/// The client of this chat, already on its way with what is new.
pub fn resume_parked(
    place: Option<String>,
    prompt: &[ChatMessage],
    last: bool,
) -> Option<Arc<dyn NativeSession>> {
    let place = place?;
    let mut to_close = Vec::new();
    let held = take_parked(&place, &mut to_close)?;
    close_all(to_close);
    if resume_held(&held, prompt, last) {
        Some(held.session)
    } else {
        held.session.close();
        None
    }
}

/// A last request without tools, such as the summary of a long task, takes over the client that waits there.
pub fn take_waiting_summary(place: &str, prompt: &[ChatMessage]) -> Option<Arc<dyn NativeSession>> {
    let mut to_close = Vec::new();
    let found = {
        let mut store = lock();
        prune_waiting(&mut store, &mut to_close);
        let index = store.waiting.iter().position(|entry| {
            entry.place.as_deref() == Some(place) && resume_held(&entry.held, prompt, true)
        });
        index.map(|index| store.waiting.remove(index).held.session)
    };
    close_all(to_close);
    found
}

/// Removes the waiting client whose next step matches these messages and hands it the results.
pub fn take_waiting_results(
    place: Option<&str>,
    client: NativeClientId,
    model: &str,
    system: &str,
    prompt: &[ChatMessage],
    tools: &[ToolDefinition],
) -> Option<Arc<dyn NativeSession>> {
    let mut to_close = Vec::new();
    let mut result: Option<Arc<dyn NativeSession>> = None;
    {
        let mut store = lock();
        prune_waiting(&mut store, &mut to_close);
        let index = match place {
            Some(place) => store
                .waiting
                .iter()
                .position(|entry| entry.place.as_deref() == Some(place)),
            None => store.waiting.iter().position(|entry| {
                entry.place.is_none()
                    && entry.held.client == client
                    && entry.held.model == model
                    && entry.held.system == system
                    && results_for(&entry.held, prompt, tools).is_some()
            }),
        };
        if let Some(index) = index {
            let entry = store.waiting.remove(index);
            match results_for(&entry.held, prompt, tools) {
                Some(results) => {
                    entry.held.session.answer(results);
                    result = Some(entry.held.session);
                }
                None => to_close.push(entry.held.session),
            }
        }
    }
    close_all(to_close);
    result
}

/// A new message cut the turn while its client waited for tool results: keep the client and
/// its conversation, marked as cut, so the next message goes on from there.
pub fn cut_waiting_for_session_key(key: &str) {
    let mut cut = Vec::new();
    {
        let mut store = lock();
        let mut index = 0;
        while index < store.waiting.len() {
            if store.waiting[index].held.session_key.as_deref() == Some(key) {
                cut.push(store.waiting.remove(index));
            } else {
                index += 1;
            }
        }
    }
    for entry in cut {
        let mut held = entry.held;
        held.cut = true;
        held.at = Instant::now();
        let session = held.session.clone();
        if !park(entry.place, held) {
            session.close();
        }
    }
}

pub fn close_waiting_for_session_key(key: &str) {
    let mut to_close = Vec::new();
    {
        let mut store = lock();
        store.waiting.retain(|entry| {
            if entry.held.session_key.as_deref() == Some(key) {
                to_close.push(entry.held.session.clone());
                false
            } else {
                true
            }
        });
    }
    close_all(to_close);
}

pub fn store_waiting(place: Option<String>, held: Held) {
    let mut to_close = Vec::new();
    {
        let mut store = lock();
        prune_waiting(&mut store, &mut to_close);
        let duplicate: Vec<usize> = store
            .waiting
            .iter()
            .enumerate()
            .filter(|(_, entry)| match (&place, &entry.place) {
                (Some(place), Some(existing)) => place == existing,
                (None, None) => {
                    entry.held.client == held.client
                        && entry.held.model == held.model
                        && entry.held.system == held.system
                }
                _ => false,
            })
            .map(|(index, _)| index)
            .collect();
        for index in duplicate.into_iter().rev() {
            let gone = store.waiting.remove(index);
            to_close.push(gone.held.session);
        }
        store.waiting.push(WaitingEntry { place, held });
    }
    close_all(to_close);
}
