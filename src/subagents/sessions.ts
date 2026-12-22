// Persistent session registry for subagents.  Backed by the same kou.db used
// for conversation messages so a restart keeps everything.
import { withDb } from "../session/store.js";

export interface AgentSession {
  id: string;
  /** Human-readable label (optional). */
  name: string;
  /** "idle" = not running, waiting for a prompt.  "asking" = finished its run
   *  and left a question/result for the base agent. */
  state: "idle" | "asking";
  createdAt: string;
  lastUsedAt: string;
  /** Total completed runs (prompts answered). */
  runs: number;
  /** Last error text, if any. */
  lastError: string;
  /** Current goal text when the session runs in goal mode; empty for a normal session. */
  goal: string;
  /** Named model profile this session's runs use; absent = the default model. */
  profile?: string;
}

/** A background subagent run in flight, durable across a process restart. */
export interface SubagentRun {
  version: 1;
  runId: string;
  sessionId: string;
  name: string;
  owner: string;
  /** Chat session that delegated the run; its result returns there even after a restart. */
  parentSessionId?: string;
  routineOwned: boolean;
  goalMode: boolean;
  goal: string;
  /** Current prompt (first task or latest reviewer feedback). */
  task: string;
  /** For goal sessions, the prompt to run next after a resume. */
  nextPrompt?: string;
  phase: "working" | "review" | "delivering";
  outcome?: { id: string; goal: string; ok: boolean; result: string };
  outcomeAt?: string;
  taskStored: boolean;
}

function parseRun(raw: string): SubagentRun | undefined {
  try {
    const parsed = JSON.parse(raw) as SubagentRun;
    if (parsed === null || typeof parsed !== "object" || parsed.version !== 1) return undefined;
    if (typeof parsed.runId !== "string" || typeof parsed.sessionId !== "string") return undefined;
    if (parsed.phase !== "working" && parsed.phase !== "review" && parsed.phase !== "delivering") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/** Saves the run in flight. A stale run cannot overwrite a newer one for the same session. */
export function saveSubagentRun(dataDir: string, run: SubagentRun): void {
  withDb(dataDir, (db) => {
    db.prepare(
      `INSERT INTO subagent_runs(session_id, run_id, state, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET run_id = excluded.run_id, state = excluded.state,
       updated_at = excluded.updated_at WHERE subagent_runs.run_id = excluded.run_id`,
    ).run(run.sessionId, run.runId, JSON.stringify(run), new Date().toISOString());
  });
}

export function clearSubagentRun(dataDir: string, sessionId: string, runId?: string): void {
  withDb(dataDir, (db) => {
    if (runId === undefined) db.prepare("DELETE FROM subagent_runs WHERE session_id = ?").run(sessionId);
    else db.prepare("DELETE FROM subagent_runs WHERE session_id = ? AND run_id = ?").run(sessionId, runId);
  });
}

export function listSubagentRuns(dataDir: string): SubagentRun[] {
  return withDb(dataDir, (db) => {
    const rows = db.prepare("SELECT state FROM subagent_runs ORDER BY rowid").all() as Array<{ state: string }>;
    return rows.flatMap((row) => {
      const run = parseRun(row.state);
      return run === undefined ? [] : [run];
    });
  });
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export function createSession(
  dataDir: string,
  session: Pick<AgentSession, "id" | "name"> & Partial<Pick<AgentSession, "state" | "goal" | "profile">>,
  owner = "",
): AgentSession {
  const now = new Date().toISOString();
  const row: AgentSession = {
    id: session.id,
    name: session.name,
    state: session.state ?? "idle",
    createdAt: now,
    lastUsedAt: now,
    runs: 0,
    lastError: "",
    goal: session.goal ?? "",
    ...(session.profile !== undefined && session.profile !== "" ? { profile: session.profile } : {}),
  };
  withDb(dataDir, (db) => {
    db.prepare(
      `INSERT INTO agent_sessions(id, name, state, created_at, last_used_at, runs, last_error, owner, goal, profile)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.id, row.name, row.state, row.createdAt, row.lastUsedAt, row.runs, row.lastError, owner, row.goal, row.profile ?? "");
  });
  return row;
}

export function getSession(dataDir: string, id: string, owner = ""): AgentSession | undefined {
  return withDb(dataDir, (db) => {
    const row = db.prepare("SELECT * FROM agent_sessions WHERE id = ? AND owner = ? AND closed_at IS NULL").get(id, owner) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return rowToSession(row);
  });
}

export function listSessions(dataDir: string, owner = ""): AgentSession[] {
  return withDb(dataDir, (db) => {
    const rows = db.prepare("SELECT * FROM agent_sessions WHERE owner = ? AND closed_at IS NULL ORDER BY last_used_at DESC").all(owner) as Array<Record<string, unknown>>;
    return rows.map(rowToSession);
  });
}

export function touchSession(dataDir: string, id: string): void {
  withDb(dataDir, (db) => {
    db.prepare("UPDATE agent_sessions SET last_used_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  });
}

export function updateSessionState(dataDir: string, id: string, state: AgentSession["state"]): void {
  withDb(dataDir, (db) => {
    db.prepare("UPDATE agent_sessions SET state = ?, last_used_at = ? WHERE id = ?").run(state, new Date().toISOString(), id);
  });
}

export function incrementRuns(dataDir: string, id: string): void {
  withDb(dataDir, (db) => {
    db.prepare("UPDATE agent_sessions SET runs = runs + 1, last_used_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  });
}

export function setSessionError(dataDir: string, id: string, error: string): void {
  withDb(dataDir, (db) => {
    db.prepare("UPDATE agent_sessions SET last_error = ?, last_used_at = ? WHERE id = ?").run(error, new Date().toISOString(), id);
  });
}

/** Replaces the session's whole goal text (empty switches it back to a normal session). */
export function setSessionGoal(dataDir: string, id: string, goal: string): void {
  withDb(dataDir, (db) => {
    db.prepare("UPDATE agent_sessions SET goal = ?, last_used_at = ? WHERE id = ?").run(goal, new Date().toISOString(), id);
  });
}

/** Assigns the session's model profile; "" clears it back to the default model. */
export function setSessionProfile(dataDir: string, id: string, profile: string): void {
  withDb(dataDir, (db) => {
    db.prepare("UPDATE agent_sessions SET profile = ?, last_used_at = ? WHERE id = ?").run(profile, new Date().toISOString(), id);
  });
}

export function deleteSession(dataDir: string, id: string): boolean {
  return withDb(dataDir, (db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = db.prepare("UPDATE agent_sessions SET closed_at = ? WHERE id = ? AND closed_at IS NULL")
        .run(new Date().toISOString(), id);
      db.prepare("DELETE FROM subagent_runs WHERE session_id = ?").run(id);
      db.prepare("DELETE FROM turn_checkpoints WHERE session_id = ?").run(`session-${id}`);
      db.exec("COMMIT");
      return result.changes > 0;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

/** Close idle workers without losing their history or interrupting recoverable work. */
export function sweepExpiredSessions(dataDir: string, ttlMs: number): string[] {
  const cutoff = new Date(Date.now() - ttlMs).toISOString();
  return withDb(dataDir, (db) =>
    db.prepare(`UPDATE agent_sessions SET closed_at = ?
      WHERE closed_at IS NULL AND last_used_at < ?
      AND NOT EXISTS (SELECT 1 FROM subagent_runs WHERE session_id = agent_sessions.id)
      AND NOT EXISTS (SELECT 1 FROM turn_checkpoints WHERE session_id = 'session-' || agent_sessions.id)
      AND NOT EXISTS (SELECT 1 FROM pending_subagent_results WHERE agent = 'session-' || agent_sessions.id)
      RETURNING id`).all(new Date().toISOString(), cutoff).map((row) => String(row.id)),
  );
}

export function countSessions(dataDir: string): number {
  return withDb(dataDir, (db) => {
    return (db.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE closed_at IS NULL").get() as { n: number }).n;
  });
}

// ---------------------------------------------------------------------------
// Internal
// ---------------------------------------------------------------------------

function rowToSession(row: Record<string, unknown>): AgentSession {
  const profile = (row.profile as string | undefined) ?? "";
  return {
    id: row.id as string,
    name: row.name as string,
    state: row.state as AgentSession["state"],
    createdAt: row.created_at as string,
    lastUsedAt: row.last_used_at as string,
    runs: row.runs as number,
    lastError: row.last_error as string,
    goal: (row.goal as string | undefined) ?? "",
    ...(profile !== "" ? { profile } : {}),
  };
}
