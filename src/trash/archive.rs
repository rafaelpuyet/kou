//! The database side of a deleted chat: its rows live in `trash/<id>/archive.sqlite`, outside
//! every query of the live database, until the chat is restored or purged.
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::session::{SessionError, SessionStore};
use crate::storage::StorageError;

const ARCHIVE_FILE: &str = "archive.sqlite";

/// Chat tables copied with the session row, and the column that links each row to its chat.
pub(super) const CHAT_TABLES: &[(&str, &str)] = &[
    ("messages", "agent"),
    ("meta", "agent"),
    ("summaries", "agent"),
    ("notices", "agent"),
    ("review_progress", "session"),
    ("review_pending", "session"),
    ("pending_subagent_results", "agent"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveInfo {
    pub id: String,
    pub name: String,
    pub deleted_at: i64,
    pub restoring: bool,
    pub settled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveMark {
    Restoring,
    Settled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemKind {
    Routine,
    Todo,
}

impl ItemKind {
    fn as_str(self) -> &'static str {
        match self {
            ItemKind::Routine => "routine",
            ItemKind::Todo => "todo",
        }
    }
}

pub fn trash_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("trash")
}

pub fn chat_dir(data_dir: &Path, id: &str) -> PathBuf {
    trash_dir(data_dir).join(id)
}

pub fn archive_file(data_dir: &Path, id: &str) -> PathBuf {
    chat_dir(data_dir, id).join(ARCHIVE_FILE)
}

pub(super) fn remove_entry(path: &Path) -> Result<(), SessionError> {
    let mut last = None;
    for attempt in 0..5 {
        if fs::symlink_metadata(path).is_err() {
            return Ok(());
        }
        let result = if path.is_dir() {
            fs::remove_dir_all(path)
        } else {
            fs::remove_file(path)
        };
        match result {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => {
                last = Some(error);
                if attempt < 4 {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }
    Err(SessionError::Storage(StorageError::Io(
        last.unwrap_or_else(|| std::io::Error::other("remove failed")),
    )))
}

fn attach(db: &Connection, path: &Path) -> Result<(), SessionError> {
    let file = path.to_string_lossy().into_owned();
    db.execute("ATTACH DATABASE ?1 AS other", [file.as_str()])?;
    Ok(())
}

fn detach(db: &Connection) -> Result<(), SessionError> {
    db.execute_batch("DETACH DATABASE other")?;
    Ok(())
}

fn columns(db: &Connection, target: &str) -> Result<Vec<String>, SessionError> {
    let (schema, table) = target.split_once('.').ok_or_else(|| {
        SessionError::Storage(StorageError::Schema(format!(
            "invalid table name: {target}"
        )))
    })?;
    let mut statement = db.prepare("SELECT name FROM pragma_table_info(?1, ?2)")?;
    let rows = statement
        .query_map(params![table, schema], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Copies by column name, so an archive outlives columns added or dropped by a later version.
pub(super) fn copy_rows(
    db: &Connection,
    from: &str,
    to: &str,
    filter: Option<(&str, &str)>,
) -> Result<(), SessionError> {
    let known: HashSet<String> = columns(db, to)?.into_iter().collect();
    let shared: Vec<String> = columns(db, from)?
        .into_iter()
        .filter(|name| known.contains(name))
        .map(|name| format!("\"{}\"", name.replace('"', "\"\"")))
        .collect();
    if shared.is_empty() {
        return Ok(());
    }
    let list = shared.join(",");
    match filter {
        Some((column, value)) => {
            let sql = format!(
                "INSERT OR IGNORE INTO {to}({list}) SELECT {list} FROM {from} WHERE \"{}\" = ?1",
                column.replace('"', "\"\"")
            );
            db.execute(&sql, [value])?;
        }
        None => {
            let sql = format!("INSERT OR IGNORE INTO {to}({list}) SELECT {list} FROM {from}");
            db.execute(&sql, [])?;
        }
    }
    Ok(())
}

/// The archive appears under its final name only when it is complete.
pub fn write_archive(
    db: &Connection,
    data_dir: &Path,
    id: &str,
    deleted_at: i64,
) -> Result<(), SessionError> {
    let dir = chat_dir(data_dir, id);
    remove_entry(&dir)?;
    fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    let partial = dir.join("archive.tmp");
    attach(db, &partial)?;
    let built = (|| -> Result<(), SessionError> {
        let tx = db.unchecked_transaction()?;
        tx.execute_batch(
            "CREATE TABLE other.info(deleted_at INTEGER NOT NULL, restoring INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE other.items(kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id));
             CREATE TABLE other.push_events(id INTEGER PRIMARY KEY, session TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT, body TEXT NOT NULL);",
        )?;
        tx.execute(
            "INSERT INTO other.info(deleted_at) VALUES (?1)",
            [deleted_at],
        )?;
        tx.execute_batch("CREATE TABLE other.sessions AS SELECT * FROM main.sessions WHERE 0")?;
        copy_rows(&tx, "main.sessions", "other.sessions", Some(("id", id)))?;
        for (table, column) in CHAT_TABLES {
            tx.execute_batch(&format!(
                "CREATE TABLE other.{table} AS SELECT * FROM main.{table} WHERE 0"
            ))?;
            copy_rows(
                &tx,
                &format!("main.{table}"),
                &format!("other.{table}"),
                Some((column, id)),
            )?;
        }
        tx.commit()?;
        Ok(())
    })();
    let detached = detach(db);
    if let Err(error) = built {
        let _ = remove_entry(&dir);
        return Err(error);
    }
    detached?;
    fs::rename(&partial, archive_file(data_dir, id))?;
    Ok(())
}

pub(super) fn open_archive(data_dir: &Path, id: &str) -> Result<Connection, SessionError> {
    let path = archive_file(data_dir, id);
    if !path.is_file() {
        return Err(SessionError::Storage(StorageError::Io(
            std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("archive not found: {id}"),
            ),
        )));
    }
    let db = Connection::open(&path)?;
    db.execute_batch("PRAGMA busy_timeout = 5000")?;
    Ok(db)
}

pub fn read_info(data_dir: &Path, id: &str) -> Result<ArchiveInfo, SessionError> {
    let db = open_archive(data_dir, id)?;
    let row: Option<(i64, i64, i64, String)> = db
        .query_row(
            "SELECT info.deleted_at, info.restoring, info.settled, sessions.name FROM info, sessions",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((deleted_at, restoring, settled, name)) = row else {
        return Err(SessionError::Storage(StorageError::Schema(
            "empty archive".to_owned(),
        )));
    };
    Ok(ArchiveInfo {
        id: id.to_owned(),
        name,
        deleted_at,
        restoring: restoring == 1,
        settled: settled == 1,
    })
}

pub fn mark_archive(data_dir: &Path, id: &str, state: ArchiveMark) -> Result<(), SessionError> {
    let db = open_archive(data_dir, id)?;
    let sql = match state {
        ArchiveMark::Restoring => "UPDATE info SET restoring = 1",
        ArchiveMark::Settled => "UPDATE info SET settled = 1",
    };
    db.execute(sql, [])?;
    Ok(())
}

pub fn save_items<T: Serialize>(
    data_dir: &Path,
    id: &str,
    kind: ItemKind,
    items: &[(String, T)],
) -> Result<(), SessionError> {
    if items.is_empty() {
        return Ok(());
    }
    let db = open_archive(data_dir, id)?;
    let tx = db.unchecked_transaction()?;
    // Archives written before items existed gain the table on their next write.
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS items(kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id))",
    )?;
    {
        let mut insert =
            tx.prepare("INSERT OR REPLACE INTO items(kind, id, body) VALUES (?1, ?2, ?3)")?;
        for (item_id, body) in items {
            let serialized = serde_json::to_string(body)
                .map_err(|error| SessionError::Storage(StorageError::Json(error)))?;
            insert.execute(params![kind.as_str(), item_id, serialized])?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn read_items<T: DeserializeOwned>(
    data_dir: &Path,
    id: &str,
    kind: ItemKind,
) -> Result<Vec<T>, SessionError> {
    let db = open_archive(data_dir, id)?;
    let exists: Option<i64> = db
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'items'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Ok(Vec::new());
    }
    let mut statement = db.prepare("SELECT body FROM items WHERE kind = ?1 ORDER BY rowid")?;
    let rows = statement.query_map([kind.as_str()], |row| row.get::<_, String>(0))?;
    let mut items = Vec::new();
    for row in rows {
        let raw = row?;
        let body = serde_json::from_str(&raw)
            .map_err(|error| SessionError::Storage(StorageError::Json(error)))?;
        items.push(body);
    }
    Ok(items)
}

/// Puts the chat back, never as the default one and under a free name.
pub(super) fn return_chat(
    store: &SessionStore,
    data_dir: &Path,
    id: &str,
    profile_exists: &dyn Fn(&str) -> bool,
) -> Result<(), SessionError> {
    let archive = archive_file(data_dir, id);
    store.with_connection(|db| {
        attach(db, &archive)?;
        let restored = (|| -> Result<(), SessionError> {
            let tx = db.unchecked_transaction()?;
            let exists: Option<i64> = tx
                .query_row("SELECT 1 FROM main.sessions WHERE id = ?1", [id], |row| {
                    row.get(0)
                })
                .optional()?;
            if exists.is_some() {
                tx.commit()?;
                return Ok(());
            }
            let (base, saved_profile): (String, String) = tx.query_row(
                "SELECT name, model_profile FROM other.sessions WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            let mut taken = HashSet::new();
            let mut statement = tx.prepare("SELECT name FROM main.sessions")?;
            let names = statement.query_map([], |row| row.get::<_, String>(0))?;
            for name in names {
                taken.insert(name?.to_lowercase());
            }
            drop(statement);
            let mut name = base.clone();
            let mut copy = 2;
            let prefix: String = base.chars().take(54).collect();
            while taken.contains(&name.to_lowercase()) {
                name = format!("{} ({copy})", prefix.trim());
                copy += 1;
            }
            copy_rows(&tx, "other.sessions", "main.sessions", None)?;
            let profile = if !saved_profile.is_empty() && profile_exists(&saved_profile) {
                saved_profile
            } else {
                String::new()
            };
            tx.execute(
                "UPDATE main.sessions SET name = ?1, is_default = 0, model_profile = ?2 WHERE id = ?3",
                params![name, profile, id],
            )?;
            for (table, _) in CHAT_TABLES {
                copy_rows(
                    &tx,
                    &format!("other.{table}"),
                    &format!("main.{table}"),
                    None,
                )?;
            }
            tx.commit()?;
            Ok(())
        })();
        let detached = detach(db);
        restored?;
        detached?;
        Ok(())
    })
}
