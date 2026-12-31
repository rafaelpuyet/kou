use std::fs;
use std::io::{BufRead, BufReader};
use std::path::Path;

use rusqlite::{Connection, params};
use serde_json::Value;

use super::StorageError;

pub fn migrate_routine_executions(db: &Connection, data_dir: &Path) -> Result<(), StorageError> {
    db.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS routine_executions(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL,
          ok INTEGER NOT NULL,
          result TEXT,
          summary TEXT,
          failure_kind TEXT,
          error TEXT,
          skip_reason TEXT,
          next_run_at TEXT,
          scheduled_at TEXT,
          session_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_routine_executions_started ON routine_executions(started_at, id);
        CREATE INDEX IF NOT EXISTS idx_routine_executions_job_started ON routine_executions(job, started_at, id);
        CREATE INDEX IF NOT EXISTS idx_routine_executions_ended ON routine_executions(ended_at, id);
        "#,
    )?;

    let dir = data_dir.join("cron").join("executions");
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };

    let mut files: Vec<_> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
        .collect();
    files.sort();

    let mut insert = db.prepare(
        "INSERT INTO routine_executions(
          job, started_at, ended_at, ok, result, summary, failure_kind, error, skip_reason, next_run_at, scheduled_at, session_id
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
    )?;

    for file in files {
        let reader = BufReader::new(fs::File::open(&file)?);
        for line in reader.lines() {
            let line = line?;
            let Ok(row) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let Some(job) = row.get("job").and_then(Value::as_str) else {
                continue;
            };
            let Some(started_at) = row.get("startedAt").and_then(Value::as_str) else {
                continue;
            };
            let Some(ok) = row.get("ok").and_then(Value::as_bool) else {
                continue;
            };
            let optional = |key: &str| row.get(key).and_then(Value::as_str);
            let ended_at = optional("endedAt").unwrap_or(started_at);
            insert.execute(params![
                job,
                started_at,
                ended_at,
                i64::from(ok),
                optional("result"),
                optional("summary"),
                optional("failureKind"),
                optional("error"),
                optional("skipReason"),
                optional("nextRunAt"),
                optional("scheduledAt"),
                optional("sessionId"),
            ])?;
        }
    }
    Ok(())
}
