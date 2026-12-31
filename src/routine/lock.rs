use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use super::RoutineError;

pub const DEFAULT_LOCK_STALE_MS: i64 = 15 * 60_000;

pub fn tick_lock_file(data_dir: &Path) -> PathBuf {
    data_dir.join("cron").join(".tick.lock")
}

/// Cross-process tick lock guard. Dropping it removes the lock only when it still holds the
/// owner's token, so a reclaimed stale lock is never deleted by its previous holder.
#[derive(Debug)]
pub struct TickLock {
    path: PathBuf,
    token: String,
    released: bool,
}

impl TickLock {
    fn remove_if_owned(&self) {
        if let Ok(current) = fs::read_to_string(&self.path)
            && current.trim() == self.token
        {
            let _ = fs::remove_file(&self.path);
        }
    }

    pub fn release(mut self) {
        self.released = true;
        self.remove_if_owned();
    }
}

impl Drop for TickLock {
    fn drop(&mut self) {
        if !self.released {
            self.remove_if_owned();
        }
    }
}

/// Returns `None` when another live holder owns the lock. A lock older than `stale_ms` is
/// reclaimed and retried once.
pub fn acquire_tick_lock(data_dir: &Path, stale_ms: i64) -> Result<Option<TickLock>, RoutineError> {
    let path = tick_lock_file(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    for _ in 0..2 {
        let token = format!("{}-{:032x}", std::process::id(), rand::random::<u128>());
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                file.write_all(token.as_bytes())?;
                file.sync_all()?;
                return Ok(Some(TickLock {
                    path,
                    token,
                    released: false,
                }));
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let stale = fs::metadata(&path)
                    .and_then(|metadata| metadata.modified())
                    .ok()
                    .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                    .is_some_and(|age| stale_ms < 0 || age.as_millis() > stale_ms as u128);
                if stale {
                    let _ = fs::remove_file(&path);
                    continue;
                }
                return Ok(None);
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(None)
}
