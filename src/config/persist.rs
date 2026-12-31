// Backup and atomic rewrite of `kou.config.json` used by the legacy migrations.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

fn backup_path(config_path: &Path) -> PathBuf {
    let mut name = config_path.as_os_str().to_owned();
    name.push(".bak");
    PathBuf::from(name)
}

/// Copies the current file to `.bak` and replaces it atomically; the original stays intact
/// when any step fails.
pub(crate) fn backup_and_write(config_path: &Path, next: &Map<String, Value>) -> io::Result<()> {
    if config_path.exists() {
        fs::copy(config_path, backup_path(config_path))?;
    }
    let mut serialized = serde_json::to_string_pretty(&Value::Object(next.clone()))
        .map_err(|error| io::Error::other(error.to_string()))?;
    serialized.push('\n');
    crate::atomic::write_atomic(config_path, &serialized)
}
