import {
  assertSegment,
  insertMessages,
  migrateLegacy,
  withDb,
  type TranscriptMessage,
} from "./store-core.js";

/** The outcome id alone repeats across restarts, so the instant is part of the identity. */
export interface PendingSubagentResult {
  id: string;
  at: string;
  ok: boolean;
}

/** The result and its pending wake-up must survive a shutdown together. */
export async function recordPendingSubagentResult(
  dataDir: string,
  agentId: string,
  result: PendingSubagentResult,
  message: TranscriptMessage,
): Promise<void> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  withDb(dataDir, (db) => {
    db.exec("BEGIN");
    try {
      const pending = db.prepare(
        "INSERT INTO pending_subagent_results(agent, id, at, ok) VALUES(?, ?, ?, ?) " +
          "ON CONFLICT(agent, id, at) DO NOTHING",
      ).run(agentId, result.id, result.at, result.ok ? 1 : 0);
      if (pending.changes !== 0) insertMessages(db, agentId, [message]);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
}

/** Clears the hold once the wake-up turn ran, so a delivered result is not announced again. */
export async function removePendingSubagentResult(
  dataDir: string,
  agentId: string,
  result: PendingSubagentResult,
): Promise<void> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  withDb(dataDir, (db) => {
    db.prepare("DELETE FROM pending_subagent_results WHERE agent = ? AND id = ? AND at = ?").run(
      agentId,
      result.id,
      result.at,
    );
  });
}

/** Notices still waiting for a turn, oldest first. */
export async function listPendingSubagentResults(
  dataDir: string,
  agentId: string,
): Promise<PendingSubagentResult[]> {
  assertSegment(agentId, "agentId");
  await migrateLegacy(dataDir);
  return withDb(dataDir, (db) => {
    const rows = db
      .prepare("SELECT id, at, ok FROM pending_subagent_results WHERE agent = ? ORDER BY at, id")
      .all(agentId) as Array<{ id: string; at: string; ok: number }>;
    return rows.map((r) => ({ id: r.id, at: r.at, ok: r.ok === 1 }));
  });
}
