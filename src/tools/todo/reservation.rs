use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::tools::run_scope::{current_run_owner, on_run_end};

const RESERVATION_TTL_MS: u64 = 30 * 60_000;

struct Reservation {
    owner: u64,
    expires_at: u64,
}

type Key = (PathBuf, String);

static RESERVATIONS: LazyLock<Mutex<HashMap<Key, Reservation>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default()
}

fn busy(id: &str) -> Value {
    json!({"error": format!("todo {id} is reserved by another run"), "busy": true})
}

fn active<'a>(
    map: &'a mut HashMap<Key, Reservation>,
    key: &Key,
    now: u64,
) -> Option<&'a mut Reservation> {
    if map.get(key).is_some_and(|entry| entry.expires_at <= now) {
        map.remove(key);
    }
    map.get_mut(key)
}

pub(super) fn reserve(data_dir: &Path, id: &str) -> Result<(), Value> {
    let Some(owner) = current_run_owner() else {
        return Err(json!({"error": "reserve requires an active run"}));
    };
    let key = (data_dir.to_path_buf(), id.to_owned());
    let now = now_ms();
    let mut map = RESERVATIONS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(entry) = active(&mut map, &key, now) {
        if entry.owner != owner {
            return Err(busy(id));
        }
        entry.expires_at = now + RESERVATION_TTL_MS;
        return Ok(());
    }
    map.insert(
        key.clone(),
        Reservation {
            owner,
            expires_at: now + RESERVATION_TTL_MS,
        },
    );
    drop(map);
    on_run_end(move || {
        let mut map = RESERVATIONS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.get(&key).is_some_and(|entry| entry.owner == owner) {
            map.remove(&key);
        }
    });
    Ok(())
}

pub(super) fn busy_if_reserved_by_other(data_dir: &Path, id: &str) -> Option<Value> {
    let key = (data_dir.to_path_buf(), id.to_owned());
    let mut map = RESERVATIONS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let owner = current_run_owner();
    let entry = active(&mut map, &key, now_ms())?;
    if Some(entry.owner) == owner {
        None
    } else {
        Some(busy(id))
    }
}
