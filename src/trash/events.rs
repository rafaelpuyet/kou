//! Events of a deleted chat in the permanent client feed (`push/queue.sqlite`): copied into
//! the archive before being removed, and copied back on restore.
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags, OptionalExtension};

use super::archive::{copy_rows, open_archive};
use crate::session::SessionError;

pub(super) fn events_file(data_dir: &Path) -> PathBuf {
    data_dir.join("push").join("queue.sqlite")
}

fn open_events(data_dir: &Path) -> Result<Option<Connection>, SessionError> {
    let path = events_file(data_dir);
    if !path.is_file() {
        return Ok(None);
    }
    let db = Connection::open(&path)?;
    db.execute_batch("PRAGMA busy_timeout = 5000")?;
    Ok(Some(db))
}

fn attach_events(archive: &Connection, data_dir: &Path) -> Result<(), SessionError> {
    let path = events_file(data_dir).to_string_lossy().into_owned();
    archive.execute("ATTACH DATABASE ?1 AS other", [path.as_str()])?;
    Ok(())
}

/// Older events carry no session and belong to the default chat; an unanswered one stays with
/// the next default.
pub(super) fn claim_default_events(data_dir: &Path, id: &str) -> Result<(), SessionError> {
    let Some(db) = open_events(data_dir)? else {
        return Ok(());
    };
    db.execute(
        "UPDATE events SET session = ?1, body = json_set(body, '$.sessionId', ?1)
         WHERE session = '' AND kind <> 'sessions-changed'
         AND id NOT IN (SELECT id FROM pending)",
        [id],
    )?;
    Ok(())
}

/// Copies first and deletes after, so repeating it after a crash loses nothing.
pub(super) fn take_events(data_dir: &Path, id: &str) -> Result<(), SessionError> {
    if !events_file(data_dir).is_file() {
        return Ok(());
    }
    let archive = open_archive(data_dir, id)?;
    attach_events(&archive, data_dir)?;
    let copied = (|| -> Result<(), SessionError> {
        let tx = archive.unchecked_transaction()?;
        copy_rows(
            &tx,
            "other.events",
            "main.push_events",
            Some(("session", id)),
        )?;
        tx.execute(
            "DELETE FROM other.pending WHERE id IN (SELECT id FROM main.push_events)",
            [],
        )?;
        tx.execute(
            "DELETE FROM other.events WHERE session = ?1 AND id IN (SELECT id FROM main.push_events)",
            [id],
        )?;
        tx.commit()?;
        Ok(())
    })();
    let detached = archive.execute_batch("DETACH DATABASE other");
    copied?;
    detached?;
    Ok(())
}

pub(super) fn return_events(data_dir: &Path, id: &str) -> Result<(), SessionError> {
    if !events_file(data_dir).is_file() {
        return Ok(());
    }
    let archive = open_archive(data_dir, id)?;
    attach_events(&archive, data_dir)?;
    let copied = (|| -> Result<(), SessionError> {
        let tx = archive.unchecked_transaction()?;
        copy_rows(&tx, "main.push_events", "other.events", None)?;
        tx.commit()?;
        Ok(())
    })();
    let detached = archive.execute_batch("DETACH DATABASE other");
    copied?;
    detached?;
    Ok(())
}

pub(super) fn has_live_events(data_dir: &Path, id: &str) -> Result<bool, SessionError> {
    let path = events_file(data_dir);
    if !path.is_file() {
        return Ok(false);
    }
    let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.execute_batch("PRAGMA busy_timeout = 5000")?;
    let found: Option<i64> = db
        .query_row(
            "SELECT 1 FROM events WHERE session = ?1 LIMIT 1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}
