use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const KEY_BYTES: usize = 32;

struct Entry {
    key: [u8; KEY_BYTES],
    at: u64,
}

static UNLOCKED: OnceLock<Mutex<HashMap<PathBuf, Entry>>> = OnceLock::new();
static OPERATION: OnceLock<Mutex<()>> = OnceLock::new();

fn entries() -> &'static Mutex<HashMap<PathBuf, Entry>> {
    UNLOCKED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Serializes read-modify-write operations on vault files inside this process.
pub fn with_vault_lock<T>(body: impl FnOnce() -> T) -> T {
    let lock = OPERATION.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    body()
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn dir_key(data_dir: &Path) -> PathBuf {
    let resolved = fs::canonicalize(data_dir)
        .or_else(|_| std::path::absolute(data_dir))
        .unwrap_or_else(|_| data_dir.to_path_buf());
    #[cfg(any(windows, target_os = "macos"))]
    {
        PathBuf::from(resolved.to_string_lossy().to_lowercase())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        resolved
    }
}

pub fn unlocked_key(data_dir: &Path) -> Option<[u8; KEY_BYTES]> {
    let map = entries()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.get(&dir_key(data_dir)).map(|entry| entry.key)
}

/// Each PIN entry approves one action; a second check after the same moment fails.
pub fn take_pin_entry(data_dir: &Path, since: u64) -> bool {
    let mut map = entries()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(entry) = map.get_mut(&dir_key(data_dir)) else {
        return false;
    };
    if entry.at <= since {
        return false;
    }
    entry.at = 0;
    true
}

pub fn set_unlocked_key(data_dir: &Path, key: &[u8; KEY_BYTES]) {
    let mut map = entries()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.insert(
        dir_key(data_dir),
        Entry {
            key: *key,
            at: now_ms(),
        },
    );
}

/// Clears the in-memory key so the next operation has to unlock again.
pub fn lock_vault(data_dir: &Path) {
    let mut map = entries()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.remove(&dir_key(data_dir));
}
