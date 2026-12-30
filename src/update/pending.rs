use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::atomic::write_atomic;

use super::UpdateError;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingAppItem {
    pub target: PathBuf,
    pub backup: PathBuf,
    #[serde(rename = "hadBackup")]
    pub had_backup: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum PendingUpdate {
    #[serde(rename = "code-volume")]
    CodeVolume {
        version: String,
        #[serde(rename = "codeDir")]
        code_dir: PathBuf,
        #[serde(rename = "releaseDir")]
        release_dir: PathBuf,
        #[serde(default)]
        previous: Option<PathBuf>,
        #[serde(default)]
        at: i64,
        #[serde(
            rename = "databaseBackup",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        database_backup: Option<String>,
    },
    #[serde(rename = "app-dir")]
    AppDir {
        version: String,
        #[serde(rename = "appRoot")]
        app_root: PathBuf,
        #[serde(rename = "backupDir")]
        backup_dir: PathBuf,
        #[serde(rename = "stageDir")]
        stage_dir: PathBuf,
        #[serde(default)]
        items: Vec<PendingAppItem>,
        #[serde(default)]
        at: i64,
        #[serde(
            rename = "databaseBackup",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        database_backup: Option<String>,
    },
    #[serde(rename = "desktop")]
    Desktop {
        version: String,
        #[serde(
            rename = "databaseBackup",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        database_backup: Option<String>,
    },
}

impl PendingUpdate {
    pub fn version(&self) -> &str {
        match self {
            Self::CodeVolume { version, .. }
            | Self::AppDir { version, .. }
            | Self::Desktop { version, .. } => version,
        }
    }

    pub fn database_backup(&self) -> Option<&str> {
        match self {
            Self::CodeVolume {
                database_backup, ..
            }
            | Self::AppDir {
                database_backup, ..
            }
            | Self::Desktop {
                database_backup, ..
            } => database_backup.as_deref(),
        }
    }
}

pub fn pending_path(data_dir: &Path) -> PathBuf {
    data_dir.join("update").join("pending.json")
}

pub(crate) fn read_pending(path: &Path) -> Result<Option<PendingUpdate>, UpdateError> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(UpdateError::new(error.to_string())),
    };
    serde_json::from_str(&raw)
        .map(Some)
        .map_err(|error| UpdateError::new(error.to_string()))
}

pub(crate) fn write_pending(data_dir: &Path, pending: &PendingUpdate) -> Result<(), UpdateError> {
    let marker = pending_path(data_dir);
    let serialized =
        serde_json::to_string(pending).map_err(|error| UpdateError::new(error.to_string()))?;
    write_atomic(&marker, &serialized).map_err(|error| UpdateError::new(error.to_string()))
}

pub(crate) fn clear_pending(data_dir: &Path) {
    let _ = fs::remove_file(pending_path(data_dir));
}

pub(crate) fn remove_path(path: &Path) -> std::io::Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if metadata.file_type().is_dir() && !metadata.file_type().is_symlink() {
        fs::remove_dir_all(path)
    } else {
        remove_link(path)
    }
}

pub(crate) fn remove_link(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => match fs::remove_dir(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        },
    }
}

#[cfg(unix)]
pub(crate) fn symlink_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
pub(crate) fn symlink_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_dir(target, link)
}

pub(crate) fn read_current_link(link: &Path) -> Option<PathBuf> {
    let metadata = fs::symlink_metadata(link).ok()?;
    if !metadata.file_type().is_symlink() {
        return None;
    }
    fs::read_link(link).ok()
}

/// Called once the server booted from the updated code: drops the backup and old releases.
pub fn mark_update_healthy(data_dir: &Path, version: &str) {
    let file = pending_path(data_dir);
    let Ok(Some(pending)) = read_pending(&file) else {
        return;
    };
    if pending.version() != version {
        return;
    }
    // Commit the healthy boot before removing anything needed for rollback.
    let _ = fs::remove_file(&file);
    crate::log_info!("[update] running {version}");
    let cleanup = || -> std::io::Result<()> {
        match &pending {
            PendingUpdate::CodeVolume { code_dir, .. } => {
                let current = read_current_link(&code_dir.join("current"));
                let releases = code_dir.join("releases");
                if releases.exists() {
                    for entry in fs::read_dir(&releases)? {
                        let entry = entry?;
                        let relative = Path::new("releases").join(entry.file_name());
                        if current.as_deref() != Some(relative.as_path()) {
                            remove_path(&entry.path())?;
                        }
                    }
                }
            }
            PendingUpdate::AppDir {
                backup_dir,
                stage_dir,
                ..
            } => {
                remove_path(backup_dir)?;
                remove_path(stage_dir)?;
            }
            PendingUpdate::Desktop { .. } => {}
        }
        remove_path(&data_dir.join("update").join("last-result.json"))?;
        Ok(())
    };
    if let Err(error) = cleanup() {
        crate::log_warn!("[update] cleanup failed after successful boot: {error}");
    }
}
