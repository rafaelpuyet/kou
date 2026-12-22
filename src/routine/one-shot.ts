import { sha256Hex } from "../hash.js";
import { log } from "../logger.js";
import { withDb } from "../storage/database.js";
import { appendExecution, type RoutineExecution } from "./executions.js";
import { deleteRoutineJob, routineJobVersion, type RoutineJobRecord } from "./store.js";

// A null execution means the history insert committed and only jobs.json cleanup remains.
async function retire(dataDir: string, key: string, execution?: RoutineExecution, name?: string, version?: string): Promise<void> {
  if (execution) await appendExecution(dataDir, execution, key);
  if (name && version) await deleteRoutineJob(dataDir, name, version);
  withDb(dataDir, db => db.prepare("DELETE FROM pending_one_shots WHERE version=?").run(key));
}

export async function completeOneShot(dataDir: string, version: string, execution: RoutineExecution): Promise<void> {
  const key = sha256Hex(version);
  withDb(dataDir, db => db.prepare("INSERT INTO pending_one_shots VALUES(?,?)").run(key, JSON.stringify(execution)));
  await retire(dataDir, key, execution, execution.job, version);
}

export function pendingOneShots(dataDir: string): Set<string> {
  return withDb(dataDir, db => new Set(db.prepare("SELECT version FROM pending_one_shots").all().map(row => String(row["version"]))));
}

export function awaitingHistory(pending: Set<string>, job: RoutineJobRecord): boolean {
  return pending.size > 0 && job.schedule.kind === "once" && pending.has(sha256Hex(routineJobVersion(job)));
}

export async function recoverOneShots(dataDir: string, records: RoutineJobRecord[]): Promise<void> {
  const pending = withDb(dataDir, db => db.prepare("SELECT version,execution FROM pending_one_shots").all());
  for (const row of pending) {
    const key = String(row["version"]);
    const match = records.find(job => job.schedule.kind === "once" && sha256Hex(routineJobVersion(job)) === key);
    try {
      const execution = row["execution"] ? JSON.parse(String(row["execution"])) : undefined;
      await retire(dataDir, key, execution, match?.name, match && routineJobVersion(match));
    } catch (error) {
      log.error("[routine] one-shot history recovery pending", error);
    }
  }
}
