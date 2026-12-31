// Data migrations: an old database upgrades by itself on open, keeps its rows, leaves a backup
// and rolls back a failing migration so the previous version can still run.
use std::fs;
use std::path::Path;

use kou::storage::{
    MIGRATIONS, Migration, MigrationContext, StorageError, ensure_migrations,
    ensure_migrations_default, open_db, user_version, with_db,
};
use rusqlite::Connection;
use tempfile::TempDir;

fn tables_of(db: &Connection) -> Vec<String> {
    let mut stmt = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .unwrap();
    stmt.query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

fn rows_of(db: &Connection, tables: &[String]) -> Vec<(String, i64)> {
    tables
        .iter()
        .map(|table| {
            let count: i64 = db
                .query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |row| {
                    row.get(0)
                })
                .unwrap();
            (table.clone(), count)
        })
        .collect()
}

fn shape_of(db: &Connection) -> (Vec<String>, Vec<String>) {
    let tables = tables_of(db);
    let mut columns = Vec::new();
    for table in &tables {
        let mut stmt = db
            .prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info(?) ORDER BY name")
            .unwrap();
        let info: Vec<String> = stmt
            .query_map([table], |row| {
                let name: String = row.get(0)?;
                let kind: String = row.get(1).unwrap_or_default();
                let notnull: i64 = row.get(2).unwrap_or(0);
                let default: String = row
                    .get::<_, Option<String>>(3)
                    .unwrap_or_default()
                    .unwrap_or_default();
                let pk: i64 = row.get(4).unwrap_or(0);
                Ok(format!("{table}:{name}:{kind}:{notnull}:{default}:{pk}"))
            })
            .unwrap()
            .map(Result::unwrap)
            .collect();
        columns.extend(info);
    }
    let mut stmt = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name")
        .unwrap();
    let indexes: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    (columns, indexes)
}

fn release_fixtures() -> Vec<(String, String)> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures");
    let mut fixtures: Vec<(String, String)> = fs::read_dir(dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            if name.starts_with("release-") && name.ends_with(".sql") {
                let sql = fs::read_to_string(entry.path()).ok()?;
                Some((name, sql))
            } else {
                None
            }
        })
        .collect();
    fixtures.sort();
    fixtures
}

#[test]
fn upgrades_each_release_fixture_to_a_clean_install_shape_without_losing_rows() {
    for (name, sql) in release_fixtures() {
        let dir = TempDir::new().unwrap();
        let file = dir.path().join("kou.db");
        let mut db = Connection::open(&file).unwrap();
        db.execute_batch(&sql).unwrap();
        let tables = tables_of(&db);
        let before = rows_of(&db, &tables);
        ensure_migrations_default(&mut db, &file).unwrap();
        assert_eq!(rows_of(&db, &tables), before, "rows changed for {name}");

        let mut clean = Connection::open_in_memory().unwrap();
        let clean_file = dir.path().join("clean").join("kou.db");
        ensure_migrations_default(&mut clean, &clean_file).unwrap();
        assert_eq!(shape_of(&db), shape_of(&clean), "shape differs for {name}");
        assert!(
            ensure_migrations_default(&mut db, &file)
                .unwrap()
                .applied
                .is_empty()
        );
    }
}

#[test]
fn upgrades_an_old_database_on_open_keeps_rows_and_leaves_one_backup() {
    let dir = TempDir::new().unwrap();
    let file = dir.path().join("kou.db");
    {
        let old = Connection::open(&file).unwrap();
        old.execute_batch(
            "CREATE TABLE messages(
               id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, role TEXT NOT NULL,
               content TEXT NOT NULL, name TEXT, at TEXT NOT NULL
             );
             INSERT INTO messages(agent, role, content, at) VALUES('kou', 'user', 'hola', '2025-01-01');",
        )
        .unwrap();
    }
    let row = with_db(dir.path(), |db| {
        let mut stmt = db.prepare("SELECT content, raw FROM messages")?;
        let rows: Vec<(String, Option<String>)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<_, _>>()?;
        Ok(rows)
    })
    .unwrap();
    assert_eq!(row, vec![("hola".to_owned(), None)]);

    let db = Connection::open(&file).unwrap();
    assert_eq!(
        user_version(&db).unwrap(),
        MIGRATIONS.last().unwrap().version
    );
    drop(db);

    let backups: Vec<_> = fs::read_dir(dir.path().join("backups"))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(backups.len(), 1);
    let backup = Connection::open(backups[0].path()).unwrap();
    let count: i64 = backup
        .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
    drop(backup);

    open_db(dir.path()).unwrap();
    assert_eq!(fs::read_dir(dir.path().join("backups")).unwrap().count(), 1);
}

#[test]
fn upgrades_partial_v2_and_preserves_pending_notifications() {
    let dir = TempDir::new().unwrap();
    let file = dir.path().join("kou.db");
    {
        let old = Connection::open(&file).unwrap();
        old.execute_batch(
            "CREATE TABLE notification_cases(
               id TEXT PRIMARY KEY, inbox TEXT, thread_id TEXT, revision INTEGER,
               changed_at INTEGER, dispatched INTEGER, resolution TEXT
             );
             INSERT INTO notification_cases VALUES ('pending','inbox','thread',1,123,0,NULL);",
        )
        .unwrap();
        ensure_migrations(
            &mut Connection::open(&file).unwrap(),
            &file,
            &MIGRATIONS[..2],
        )
        .unwrap();
    }
    for _ in 0..2 {
        let db = open_db(dir.path()).unwrap();
        let row: (i64, i64, i64, i64, Option<String>) = db
            .query_row(
                "SELECT opened_at, due_at, attempts, next_attempt_at, last_error FROM notification_cases WHERE id = 'pending'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            )
            .unwrap();
        assert_eq!(row, (123, 123, 0, 0, None));
    }
}

fn baseline_up(db: &Connection, _ctx: &MigrationContext) -> Result<(), StorageError> {
    db.execute_batch("CREATE TABLE added(id INTEGER)")?;
    Ok(())
}

fn broken_up(db: &Connection, _ctx: &MigrationContext) -> Result<(), StorageError> {
    db.execute_batch("UPDATE keep SET value = 'roto'")?;
    Err(StorageError::Migration("boom".to_owned()))
}

fn fixed_up(db: &Connection, _ctx: &MigrationContext) -> Result<(), StorageError> {
    db.execute_batch("UPDATE keep SET value = 'nuevo'")?;
    Ok(())
}

#[test]
fn rolls_back_a_failing_migration_and_applies_a_fixed_one_later() {
    let dir = TempDir::new().unwrap();
    let file = dir.path().join("kou.db");
    let mut db = Connection::open(&file).unwrap();
    db.execute_batch(
        "CREATE TABLE keep(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
         INSERT INTO keep(value) VALUES('vivo');",
    )
    .unwrap();
    let broken = [
        Migration {
            version: 1,
            name: "baseline",
            up: baseline_up,
        },
        Migration {
            version: 2,
            name: "broken",
            up: broken_up,
        },
    ];
    let error = ensure_migrations(&mut db, &file, &broken)
        .err()
        .unwrap()
        .to_string();
    assert!(
        error.contains("Migration 2 (broken) failed: Migration(\"boom\")")
            || error.contains("boom"),
        "{error}"
    );
    assert_eq!(user_version(&db).unwrap(), 0);
    let added: Option<String> = db
        .query_row(
            "SELECT name FROM sqlite_master WHERE name = 'added'",
            [],
            |row| row.get(0),
        )
        .ok();
    assert!(added.is_none());
    let value: String = db
        .query_row("SELECT value FROM keep", [], |row| row.get(0))
        .unwrap();
    assert_eq!(value, "vivo");
    assert!(fs::read_dir(dir.path().join("backups")).unwrap().count() >= 1);

    let fixed = [
        Migration {
            version: 1,
            name: "baseline",
            up: baseline_up,
        },
        Migration {
            version: 2,
            name: "fixed",
            up: fixed_up,
        },
    ];
    let result = ensure_migrations(&mut db, &file, &fixed).unwrap();
    assert_eq!(result.applied, vec![1, 2]);
    let value: String = db
        .query_row("SELECT value FROM keep", [], |row| row.get(0))
        .unwrap();
    assert_eq!(value, "nuevo");
}

#[test]
fn refuses_a_database_written_by_a_newer_version() {
    let dir = TempDir::new().unwrap();
    let file = dir.path().join("kou.db");
    let mut db = Connection::open(&file).unwrap();
    db.execute_batch("PRAGMA user_version = 99").unwrap();
    let error = ensure_migrations_default(&mut db, &file)
        .err()
        .unwrap()
        .to_string();
    assert!(error.contains("newer than this build supports"), "{error}");
}

#[test]
fn upgrades_a_v5_database_that_lacks_newer_tables() {
    let dir = TempDir::new().unwrap();
    let file = dir.path().join("kou.db");
    {
        let old = Connection::open(&file).unwrap();
        old.execute_batch(
            "PRAGMA user_version = 5;
             CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, role TEXT NOT NULL,
               content TEXT NOT NULL, name TEXT, at TEXT NOT NULL);
             INSERT INTO messages(agent, role, content, at) VALUES('kou', 'user', 'hola', '2025-01-01');",
        )
        .unwrap();
    }
    let mut db = Connection::open(&file).unwrap();
    let first = ensure_migrations_default(&mut db, &file).unwrap();
    assert!(first.applied.contains(&6));
    assert_eq!(
        user_version(&db).unwrap(),
        MIGRATIONS.last().unwrap().version
    );
    for table in [
        "sets",
        "records",
        "review_progress",
        "review_pending",
        "server_days",
    ] {
        let exists: Option<String> = db
            .query_row(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
                [table],
                |row| row.get(0),
            )
            .ok();
        assert_eq!(exists.as_deref(), Some(table));
    }
    db.execute_batch("INSERT INTO sets(name, created_at, updated_at) VALUES('personas', 't', 't')")
        .unwrap();
    db.execute_batch(
        "INSERT INTO review_pending(session, last_id, reason) VALUES('s', 1, 'manual')",
    )
    .unwrap();
    let count: i64 = db
        .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
    assert!(
        ensure_migrations_default(&mut db, &file)
            .unwrap()
            .applied
            .is_empty()
    );
}
