import { closeSync, openSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";

function forEachLine(path: string, onLine: (line: string) => void): void {
  const fd = openSync(path, "r");
  try {
    const decoder = new StringDecoder("utf-8");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let carry = "";
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (bytes <= 0) break;
      const text = carry + decoder.write(buffer.subarray(0, bytes));
      const lines = text.split(/\r?\n/);
      carry = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    }
    const tail = carry + decoder.end();
    if (tail.trim() !== "") onLine(tail);
  } finally {
    closeSync(fd);
  }
}

export function migrateRoutineExecutions(db: DatabaseSync, dataDir: string): void {
  db.exec(`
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
  `);
  const dir = join(dataDir, "cron", "executions");
  let files: string[];
  try {
    files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return;
  }
  const insert = db.prepare(
    `INSERT INTO routine_executions(
      job, started_at, ended_at, ok, result, summary, failure_kind, error, skip_reason, next_run_at, scheduled_at, session_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const file of files) {
    forEachLine(join(dir, file), (line) => {
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line);
      } catch {
        return;
      }
      if (!row || typeof row["job"] !== "string" || typeof row["startedAt"] !== "string" || typeof row["ok"] !== "boolean") return;
      const optional = (key: string) => typeof row[key] === "string" ? row[key] : null;
      insert.run(row["job"], row["startedAt"], optional("endedAt") ?? row["startedAt"], Number(row["ok"]),
        optional("result"), optional("summary"), optional("failureKind"), optional("error"),
        optional("skipReason"), optional("nextRunAt"), optional("scheduledAt"), optional("sessionId"));

    });
  }
}
