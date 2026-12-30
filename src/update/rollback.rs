// Supervisor rollback: restores the previous code and database snapshot when the updated
// server does not boot, and records the failure for the update status.
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use rand::Rng;
use rusqlite::{Connection, OpenFlags};
use serde_json::json;

use crate::atomic::write_atomic;

use super::pending::{
    PendingUpdate, pending_path, read_pending, remove_link, remove_path, symlink_dir,
};
use super::{UpdateError, now_ms};

fn absolute(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

fn is_inside(base: &Path, candidate: &Path) -> bool {
    if candidate.as_os_str().is_empty() {
        return false;
    }
    let base = absolute(base);
    let candidate = absolute(candidate);
    candidate == base || candidate.starts_with(&base)
}

fn rollback_failed() -> UpdateError {
    UpdateError::new("Update rollback failed. The recovery record was preserved.")
}

/// Restores the previous code and, when present, the database snapshot. Returns false when
/// there was no pending update.
pub fn rollback_pending(data_dir: &Path, interrupted_only: bool) -> Result<bool, UpdateError> {
    let update_dir = data_dir.join("update");
    let pending_file = pending_path(data_dir);
    let Some(pending) = read_pending(&pending_file)? else {
        return Ok(false);
    };
    match &pending {
        PendingUpdate::CodeVolume { .. } | PendingUpdate::AppDir { .. } => {}
        PendingUpdate::Desktop { .. } => {
            return Err(UpdateError::new("Invalid pending update"));
        }
    }
    // A complete app swap removes the stage before requesting a restart.
    if interrupted_only && pending.database_backup().is_none() {
        let app_incomplete = matches!(
            &pending,
            PendingUpdate::AppDir { stage_dir, .. } if stage_dir.exists()
        );
        if !app_incomplete {
            return Ok(false);
        }
    }
    let version = pending.version().to_owned();
    let outcome = (|| -> Result<(), UpdateError> {
        if let Some(backup) = pending.database_backup() {
            restore_database(data_dir, backup).map_err(|error| UpdateError::new(error.0))?;
        }
        match &pending {
            PendingUpdate::CodeVolume {
                code_dir,
                release_dir,
                previous,
                ..
            } => {
                if !is_inside(data_dir, code_dir)
                    && !is_inside(
                        absolute(data_dir)
                            .parent()
                            .unwrap_or_else(|| Path::new("/")),
                        code_dir,
                    )
                {
                    return Err(UpdateError::new(
                        "pending codeDir is outside the expected roots",
                    ));
                }
                let link = code_dir.join("current");
                if let Some(previous) = previous {
                    let tmp = code_dir.join(format!(".current-rollback-{}", std::process::id()));
                    remove_link(&tmp).map_err(|error| UpdateError::new(error.to_string()))?;
                    symlink_dir(previous, &tmp)
                        .map_err(|error| UpdateError::new(error.to_string()))?;
                    if fs::rename(&tmp, &link).is_err() {
                        // Windows cannot rename a symlink over an existing directory symlink.
                        remove_link(&link).map_err(|error| UpdateError::new(error.to_string()))?;
                        fs::rename(&tmp, &link)
                            .map_err(|error| UpdateError::new(error.to_string()))?;
                    }
                } else {
                    remove_link(&link).map_err(|error| UpdateError::new(error.to_string()))?;
                }
                remove_path(release_dir).map_err(|error| UpdateError::new(error.to_string()))?;
            }
            PendingUpdate::AppDir {
                app_root,
                backup_dir,
                stage_dir,
                items,
                ..
            } => {
                for item in items {
                    if !is_inside(app_root, &item.target) {
                        return Err(UpdateError::new("pending target is outside appRoot"));
                    }
                    if item.had_backup && !item.backup.exists() {
                        continue;
                    }
                    remove_path(&item.target)
                        .map_err(|error| UpdateError::new(error.to_string()))?;
                    if item.had_backup {
                        fs::rename(&item.backup, &item.target)
                            .map_err(|error| UpdateError::new(error.to_string()))?;
                    }
                }
                remove_path(backup_dir).map_err(|error| UpdateError::new(error.to_string()))?;
                remove_path(stage_dir).map_err(|error| UpdateError::new(error.to_string()))?;
            }
            PendingUpdate::Desktop { .. } => {}
        }
        fs::create_dir_all(&update_dir).map_err(|error| UpdateError::new(error.to_string()))?;
        let result = json!({
            "version": version,
            "error": "The updated server did not start.",
            "at": now_ms(),
        });
        write_atomic(
            &update_dir.join("last-result.json"),
            &serde_json::to_string(&result).unwrap_or_default(),
        )
        .map_err(|error| UpdateError::new(error.to_string()))?;
        Ok(())
    })();
    if outcome.is_err() {
        return Err(rollback_failed());
    }
    match fs::remove_file(&pending_file) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(true),
        Err(error) => Err(UpdateError::new(error.to_string())),
    }
}

fn snapshot_name_version(name: &str) -> Option<i64> {
    let rest = name.strip_prefix("kou-v")?;
    let (version, tail) = rest.split_once('-')?;
    if !tail.ends_with(".db") {
        return None;
    }
    let stamp = tail.strip_suffix(".db")?;
    if stamp.is_empty()
        || !stamp
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'T' | b'Z' | b'-'))
    {
        return None;
    }
    version.parse().ok()
}

fn restore_database(data_dir: &Path, name: &str) -> Result<(), UpdateError> {
    let Some(expected_version) = snapshot_name_version(name) else {
        return Err(UpdateError::new("Invalid database snapshot name"));
    };
    let backups = data_dir.join("backups");
    let source = backups.join(name);
    let backups_dir = fs::symlink_metadata(&backups).ok();
    let source_meta = fs::symlink_metadata(&source).ok();
    if !backups_dir.is_some_and(|meta| meta.file_type().is_dir())
        || !source_meta.is_some_and(|meta| meta.file_type().is_file() && meta.len() > 0)
    {
        return Err(UpdateError::new("Invalid database snapshot"));
    }
    let target = data_dir.join("kou.db");
    let suffix: u64 = rand::rng().random();
    let temp = data_dir.join(format!("kou.db.restore-{suffix:016x}"));
    let outcome = (|| -> Result<(), UpdateError> {
        let mut reader =
            File::open(&source).map_err(|error| UpdateError::new(error.to_string()))?;
        let mut writer = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|error| UpdateError::new(error.to_string()))?;
        io::copy(&mut reader, &mut writer).map_err(|error| UpdateError::new(error.to_string()))?;
        drop(writer);
        let db = Connection::open_with_flags(&temp, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|_| UpdateError::new("Damaged database snapshot"))?;
        let quick_check: String = db
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .map_err(|_| UpdateError::new("Damaged database snapshot"))?;
        let user_version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|_| UpdateError::new("Damaged database snapshot"))?;
        drop(db);
        if quick_check != "ok" || user_version != expected_version {
            return Err(UpdateError::new("Damaged database snapshot"));
        }
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut sidecar = target.as_os_str().to_owned();
            sidecar.push(suffix);
            let _ = fs::remove_file(PathBuf::from(sidecar));
        }
        fs::rename(&temp, &target).map_err(|error| UpdateError::new(error.to_string()))?;
        Ok(())
    })();
    let _ = fs::remove_file(&temp);
    outcome
}
