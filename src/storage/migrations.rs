// Versioned data migrations for kou.db. Every persisted-shape change adds a numbered entry;
// pending entries run in order inside a transaction, with a copy of the database taken first.
// If a migration throws, the entire upgrade rolls back to the starting version.
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use base64::Engine;
use chrono::Utc;
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::Value;

use super::StorageError;
use super::execution_migration::migrate_routine_executions;
use super::schema::{
    BASELINE_SCHEMA, MODEL_CAPABILITIES_SCHEMA, PAIR_LIMITS_SCHEMA, PUSH_SCHEMA, RUNTIME_SCHEMA,
};

const KEEP_BACKUPS: usize = 5;

pub struct MigrationContext {
    pub data_dir: PathBuf,
    pub db_file: PathBuf,
}

pub struct Migration {
    pub version: i64,
    pub name: &'static str,
    pub up: fn(&Connection, &MigrationContext) -> Result<(), StorageError>,
}

fn legacy_public_key(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    if text.is_empty() {
        return None;
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(text)
        .ok()?;
    if decoded.len() != 32 {
        return None;
    }
    Some(base64::engine::general_purpose::STANDARD.encode(decoded))
}

fn import_legacy_push_state(db: &Connection, data_dir: &Path) -> Result<(), StorageError> {
    let Ok(raw) = fs::read_to_string(data_dir.join("push").join("devices.json")) else {
        return Ok(());
    };
    let Ok(Value::Object(source)) = serde_json::from_str::<Value>(&raw) else {
        return Ok(());
    };
    let mut insert_device = db.prepare_cached(
        "INSERT OR IGNORE INTO push_devices(id, name, token_hash, public_key, created_at, last_seen, revoked_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?;
    for row in source
        .get("devices")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(row) = row.as_object() else { continue };
        let id = row
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let token_hash = row
            .get("tokenHash")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let created_at = row.get("createdAt").and_then(Value::as_f64);
        let Some(created_at) = created_at.filter(|value| value.is_finite()) else {
            continue;
        };
        if id.is_empty() || token_hash.is_empty() {
            continue;
        }
        let name = row
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or("phone");
        let last_seen = row
            .get("lastSeen")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite());
        let revoked_at = row
            .get("revokedAt")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite());
        insert_device.execute(params![
            id,
            name,
            token_hash,
            legacy_public_key(row.get("publicKey")),
            created_at,
            last_seen,
            revoked_at,
        ])?;
    }
    let mut insert_code =
        db.prepare_cached("INSERT OR IGNORE INTO push_codes(code, expires_at) VALUES (?1, ?2)")?;
    for row in source
        .get("codes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(row) = row.as_object() else { continue };
        let code = row
            .get("code")
            .and_then(Value::as_str)
            .map(|code| code.trim().to_uppercase())
            .unwrap_or_default();
        let Some(expires_at) = row
            .get("expiresAt")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
        else {
            continue;
        };
        if code.is_empty() {
            continue;
        }
        insert_code.execute(params![code, expires_at])?;
    }
    Ok(())
}

fn add_column(
    db: &Connection,
    table: &str,
    column: &str,
    column_type: &str,
) -> Result<bool, StorageError> {
    let exists = db
        .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?")?
        .exists(params![table, column])?;
    if exists {
        return Ok(false);
    }
    db.execute(
        &format!("ALTER TABLE {table} ADD COLUMN {column} {column_type}"),
        [],
    )?;
    Ok(true)
}

fn migrate_sessions(db: &Connection, _ctx: &MigrationContext) -> Result<(), StorageError> {
    db.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS agent_sessions(
          id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'idle',
          created_at TEXT NOT NULL, last_used_at TEXT NOT NULL, runs INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS subagent_runs(
          session_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS turn_checkpoints(
          session_id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, owner TEXT NOT NULL,
          state TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS routine_sessions(
          id TEXT PRIMARY KEY, job TEXT NOT NULL, state TEXT NOT NULL, active INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_routine_active ON routine_sessions(job, active);
        CREATE INDEX IF NOT EXISTS idx_routine_pending ON routine_sessions(active) WHERE active = 1;
        CREATE INDEX IF NOT EXISTS idx_routine_case ON routine_sessions(
          job, json_extract(state, '$.notification.id'), json_extract(state, '$.notification.revision')
        ) WHERE json_extract(state, '$.notification.id') IS NOT NULL;
        "#,
    )?;
    // Previous installations added these fields lazily, so databases at the same version can differ.
    add_column(db, "messages", "raw", "TEXT")?;
    add_column(db, "sessions", "model_profile", "TEXT NOT NULL DEFAULT ''")?;
    for column in ["owner", "goal", "profile"] {
        add_column(db, "agent_sessions", column, "TEXT NOT NULL DEFAULT ''")?;
    }
    add_column(db, "agent_sessions", "closed_at", "TEXT")?;
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_active_agents ON agent_sessions(last_used_at) WHERE closed_at IS NULL",
        [],
    )?;
    for column in ["opened_at", "due_at"] {
        if add_column(
            db,
            "notification_cases",
            column,
            "INTEGER NOT NULL DEFAULT 0",
        )? {
            db.execute(
                &format!(
                    "UPDATE notification_cases SET {column} = changed_at WHERE resolution IS NULL"
                ),
                [],
            )?;
        }
    }
    add_column(
        db,
        "notification_cases",
        "attempts",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column(
        db,
        "notification_cases",
        "next_attempt_at",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column(db, "notification_cases", "last_error", "TEXT")?;
    Ok(())
}

pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "baseline",
        up: |db, _ctx| {
            db.execute_batch(BASELINE_SCHEMA)?;
            Ok(())
        },
    },
    Migration {
        version: 2,
        name: "push devices in sqlite",
        up: |db, ctx| {
            db.execute_batch(PUSH_SCHEMA)?;
            import_legacy_push_state(db, &ctx.data_dir)
        },
    },
    Migration {
        version: 3,
        name: "session history and pending work",
        up: migrate_sessions,
    },
    Migration {
        version: 4,
        name: "routine executions in sqlite",
        up: |db, ctx| migrate_routine_executions(db, &ctx.data_dir),
    },
    Migration {
        version: 5,
        name: "persistent deadlines and model availability",
        up: |db, _ctx| {
            db.execute_batch(PAIR_LIMITS_SCHEMA)?;
            db.execute_batch(RUNTIME_SCHEMA)?;
            Ok(())
        },
    },
    Migration {
        version: 6,
        name: "runtime tables for upgraded databases",
        up: |db, _ctx| {
            db.execute_batch(BASELINE_SCHEMA)?;
            db.execute_batch(PAIR_LIMITS_SCHEMA)?;
            db.execute_batch(RUNTIME_SCHEMA)?;
            Ok(())
        },
    },
    Migration {
        version: 7,
        name: "one-shot history recovery",
        up: |db, _ctx| {
            db.execute_batch(
                "CREATE TABLE pending_one_shots(version TEXT PRIMARY KEY, execution TEXT)",
            )?;
            Ok(())
        },
    },
    Migration {
        version: 8,
        name: "checkpoint media",
        up: |db, _ctx| {
            db.execute_batch(
                "CREATE TABLE IF NOT EXISTS turn_checkpoint_media(
                  session_id TEXT NOT NULL REFERENCES turn_checkpoints(session_id) ON DELETE CASCADE,
                  hash TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(session_id, hash))",
            )?;
            Ok(())
        },
    },
    Migration {
        version: 9,
        name: "persisted model media capabilities",
        up: |db, _ctx| {
            db.execute_batch(MODEL_CAPABILITIES_SCHEMA)?;
            Ok(())
        },
    },
    Migration {
        version: 10,
        name: "first run state",
        up: |db, _ctx| {
            db.execute_batch(
                "CREATE TABLE setup(finished_at TEXT NOT NULL);
                 INSERT INTO setup SELECT max(created_at) FROM sessions HAVING count(*) > 0",
            )?;
            Ok(())
        },
    },
    Migration {
        version: 11,
        name: "published model context windows",
        up: |db, _ctx| {
            db.execute_batch("ALTER TABLE model_capabilities ADD COLUMN context_window INTEGER")?;
            Ok(())
        },
    },
    Migration {
        version: 12,
        name: "open routine script failures",
        up: |db, _ctx| {
            db.execute_batch(
                "CREATE TABLE routine_script_failures(job TEXT PRIMARY KEY, version TEXT NOT NULL, woken INTEGER NOT NULL)",
            )?;
            Ok(())
        },
    },
];

fn schema_version(db: &Connection) -> Result<i64, StorageError> {
    user_version(db)
}

fn has_tables(db: &Connection) -> Result<bool, StorageError> {
    let count: i64 = db.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'",
        [],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

fn backup_timestamp() -> String {
    Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ").to_string()
}

/// Copies the database with VACUUM INTO (safe while open) and keeps only the newest backups.
fn backup_database(db: &Connection, db_file: &Path, version: i64) -> Result<PathBuf, StorageError> {
    let data_dir = db_file.parent().unwrap_or_else(|| Path::new("."));
    let backup_dir = data_dir.join("backups");
    fs::create_dir_all(&backup_dir)?;
    let stem = db_file
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or("kou");
    let prefix = format!("{stem}-v{version}-");
    let mut target = backup_dir.join(format!("{prefix}{}.db", backup_timestamp()));
    let mut suffix = 1;
    while target.exists() {
        target = backup_dir.join(format!("{prefix}{}-{suffix}.db", backup_timestamp()));
        suffix += 1;
    }
    db.execute("VACUUM INTO ?1", [target.to_string_lossy().as_ref()])?;

    let mut backups: Vec<(SystemTime, PathBuf)> = fs::read_dir(&backup_dir)?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".db"))
        })
        .filter_map(|path| {
            let mtime = fs::metadata(&path).and_then(|meta| meta.modified()).ok()?;
            Some((mtime, path))
        })
        .collect();
    backups.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, stale) in backups.into_iter().skip(KEEP_BACKUPS) {
        let _ = fs::remove_file(stale);
    }
    Ok(target)
}

fn write_atomic(path: &Path, contents: &str) -> Result<(), StorageError> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file");
    let temp = dir.join(format!(".{file_name}.tmp-{}", std::process::id()));
    fs::write(&temp, contents)?;
    fs::rename(&temp, path)?;
    Ok(())
}

fn record_pending_backup(db_file: &Path, backup: &Path) -> Result<(), StorageError> {
    if db_file.file_name().and_then(|name| name.to_str()) != Some("kou.db") {
        return Ok(());
    }
    let marker = db_file
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("update")
        .join("pending.json");
    if !marker.exists() {
        return Ok(());
    }
    let raw = fs::read_to_string(&marker)?;
    let Ok(mut pending) = serde_json::from_str::<Value>(&raw) else {
        return Ok(());
    };
    let Some(object) = pending.as_object_mut() else {
        return Ok(());
    };
    if object
        .get("databaseBackup")
        .is_some_and(|value| !value.is_null())
    {
        return Ok(());
    }
    let Some(name) = backup.file_name().and_then(|name| name.to_str()) else {
        return Ok(());
    };
    object.insert("databaseBackup".to_owned(), Value::String(name.to_owned()));
    write_atomic(&marker, &serde_json::to_string(&pending)?)?;
    Ok(())
}

pub struct MigrationResult {
    pub from: i64,
    pub to: i64,
    pub applied: Vec<i64>,
    pub backup: Option<PathBuf>,
}

/// Brings the open database to the newest known schema version. Runs pending migrations in
/// order in one transaction. The copy taken beforehand stays under <dataDir>/backups.
pub fn ensure_migrations(
    db: &mut Connection,
    db_file: &Path,
    migrations: &[Migration],
) -> Result<MigrationResult, StorageError> {
    let from = schema_version(db)?;
    let mut ordered: Vec<&Migration> = migrations.iter().collect();
    ordered.sort_by_key(|migration| migration.version);
    let latest_known = ordered
        .last()
        .map(|migration| migration.version)
        .unwrap_or(0);
    if from > latest_known {
        return Err(StorageError::Schema(format!(
            "Database schema version {from} is newer than this build supports ({latest_known}). Update kou before using this data."
        )));
    }
    if from == latest_known {
        return Ok(MigrationResult {
            from,
            to: from,
            applied: Vec::new(),
            backup: None,
        });
    }
    let backup = if from > 0 || has_tables(db)? {
        Some(backup_database(db, db_file, from)?)
    } else {
        None
    };
    if let Some(backup) = &backup {
        record_pending_backup(db_file, backup)?;
    }
    let ctx = MigrationContext {
        data_dir: db_file
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf(),
        db_file: db_file.to_path_buf(),
    };

    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current = schema_version(&tx)?;
    if current > latest_known {
        return Err(StorageError::Schema(
            "Database changed to an unsupported version during upgrade".to_owned(),
        ));
    }
    let mut applied: Vec<i64> = Vec::new();
    for migration in ordered {
        if migration.version <= current {
            continue;
        }
        let previous = applied.last().copied().unwrap_or(current);
        if migration.version <= previous {
            return Err(StorageError::Schema(format!(
                "Invalid migration version: {}",
                migration.version
            )));
        }
        (migration.up)(&tx, &ctx).map_err(|error| {
            StorageError::Migration(format!(
                "Migration {} ({}) failed: {error}",
                migration.version, migration.name
            ))
        })?;
        applied.push(migration.version);
    }
    tx.pragma_update(None, "user_version", latest_known)?;
    tx.commit()?;
    Ok(MigrationResult {
        from,
        to: latest_known,
        applied,
        backup,
    })
}

pub fn ensure_migrations_default(
    db: &mut Connection,
    db_file: &Path,
) -> Result<MigrationResult, StorageError> {
    ensure_migrations(db, db_file, MIGRATIONS)
}

/// Reads the schema version of an open database.
pub fn user_version(db: &Connection) -> Result<i64, StorageError> {
    let value: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    Ok(value.max(0))
}
