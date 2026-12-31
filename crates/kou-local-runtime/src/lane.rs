use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

static LANES: OnceLock<Mutex<HashMap<String, &'static Mutex<()>>>> = OnceLock::new();

/// Serializes inference per lane. Lanes are fixed per model kind and name, so the registry
/// stays bounded by the models the process actually uses.
pub fn lock_lane(lane: &str) -> MutexGuard<'static, ()> {
    let lanes = LANES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = lanes.lock().unwrap_or_else(|e| e.into_inner());
    let slot = match guard.get(lane) {
        Some(slot) => *slot,
        None => {
            let slot: &'static Mutex<()> = Box::leak(Box::new(Mutex::new(())));
            guard.insert(lane.to_string(), slot);
            slot
        }
    };
    drop(guard);
    slot.lock().unwrap_or_else(|e| e.into_inner())
}
