import { withDb } from "../storage/database.js";
import { log } from "../logger.js";
import { routineJobVersion, type RoutineJobRecord } from "./store.js";

/** Opens a turn in the chat of a routine. False when it could not run and is worth trying again. */
export type WakeAgent = (sessionId: string, text: string, started: () => void) => Promise<boolean>;

interface ScriptFailure {
  dataDir: string;
  job: RoutineJobRecord;
  sessionId: string;
  /** Writes the failure in that chat. */
  record: () => Promise<boolean>;
  wake?: WakeAgent | undefined;
}

const waking = new Set<string>();

function wakeText(name: string): string {
  return `[routine:${name} @ ${new Date().toISOString()}] This routine's script broke, and this turn opened so that you look into it. The error is in its "Failed" entry in this chat.

Find the cause, starting from the routine and what its script reads. If you can fix it without a decision from the person, fix it, check that it works and tell them only what matters to them. If it needs their decision, judge by the case and by what they already told you, and make that decision easy. If it cannot be closed now, leave it as a task with what you tried. Before repeating anything the script does outside, check what it already did.

Nothing retries this run. The same failure will not open another turn until the script works again or the routine changes.`;
}

/** One breakdown reaches the chat once and wakes its agent once. True when this opened it. */
export async function reportScriptFailure({ dataDir, job, sessionId, record, wake }: ScriptFailure): Promise<boolean> {
  const name = job.name ?? "";
  const version = routineJobVersion(job);
  const open = withDb(dataDir, (db) => db.prepare("SELECT woken FROM routine_script_failures WHERE job = ? AND version = ?").get(name, version));
  if (open === undefined) {
    if (!(await record())) log.warn(`[routine] ${name} could not record its script failure in the chat`);
    withDb(dataDir, (db) => db.prepare("INSERT OR REPLACE INTO routine_script_failures(job, version, woken) VALUES (?, ?, 0)").run(name, version));
  }
  const key = `${dataDir}\0${name}`;
  if (wake === undefined || open?.["woken"] === 1 || waking.has(key)) return open === undefined;
  const mark = (woken: number): void => {
    withDb(dataDir, (db) => db.prepare("UPDATE routine_script_failures SET woken = ? WHERE job = ? AND version = ?").run(woken, name, version));
  };
  waking.add(key);
  void wake(sessionId, wakeText(name), () => mark(1))
    .then((ran) => { if (!ran) mark(0); })
    .catch((err: unknown) => log.warn(`[routine] ${name} could not wake its chat: ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => waking.delete(key));
  return open === undefined;
}

export function closeScriptFailure(dataDir: string, name: string): void {
  withDb(dataDir, (db) => db.prepare("DELETE FROM routine_script_failures WHERE job = ?").run(name));
}

export function pruneScriptFailures(dataDir: string, names: readonly string[]): void {
  withDb(dataDir, (db) => db.prepare("DELETE FROM routine_script_failures WHERE job NOT IN (SELECT value FROM json_each(?))").run(JSON.stringify(names)));
}
