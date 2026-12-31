mod execution_migration;
mod migrations;
pub(crate) mod schema;

use std::fs;
use std::path::Path;

use rusqlite::Connection;

pub use migrations::{
    MIGRATIONS, Migration, MigrationContext, MigrationResult, ensure_migrations,
    ensure_migrations_default, user_version,
};

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error("schema: {0}")]
    Schema(String),
    #[error("{0}")]
    Migration(String),
}

pub fn open_db(data_dir: &Path) -> Result<Connection, StorageError> {
    fs::create_dir_all(data_dir)?;
    let file = data_dir.join("kou.db");
    let mut db = Connection::open(&file)?;
    db.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON")?;
    ensure_migrations_default(&mut db, &file)?;
    Ok(db)
}

pub fn with_db<T>(
    data_dir: &Path,
    f: impl FnOnce(&Connection) -> Result<T, StorageError>,
) -> Result<T, StorageError> {
    let db = open_db(data_dir)?;
    f(&db)
}
