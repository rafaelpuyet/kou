//! One instance per data folder: SQLite holds an exclusive lock that the operating system
//! releases even when the process dies.
use std::path::{Path, PathBuf};

use rusqlite::Connection;

pub const LOCK_FILE: &str = "instance.lock";
pub const LOCKED_MESSAGE: &str =
    "another kou is already running on this data folder; stop it before starting this one";

/// Holds the data folder for the lifetime of the value; dropping it releases the lock.
pub struct InstanceLock {
    path: PathBuf,
    connection: Option<Connection>,
}

impl InstanceLock {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn release(mut self) {
        self.connection.take();
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        self.connection.take();
    }
}

/// Takes the data folder for this process. Fails when another process holds it.
pub fn acquire_instance_lock(data_dir: &Path) -> Result<InstanceLock, String> {
    std::fs::create_dir_all(data_dir).map_err(|error| error.to_string())?;
    let path = data_dir.join(LOCK_FILE);
    let connection = Connection::open(&path).map_err(|error| error.to_string())?;
    connection
        .busy_timeout(std::time::Duration::from_millis(0))
        .map_err(|error| error.to_string())?;
    if let Err(error) = connection.execute_batch("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE") {
        let code = error.sqlite_error_code();
        if matches!(
            code,
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
        ) {
            return Err(LOCKED_MESSAGE.to_owned());
        }
        return Err(error.to_string());
    }
    Ok(InstanceLock {
        path,
        connection: Some(connection),
    })
}
