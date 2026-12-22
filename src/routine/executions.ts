import { withDb } from "../storage/database.js";
import { redact } from "../logger.js";
import { DREAMING_NAME } from "./defaults.js";
import { DIGEST_PREFIX, DIGEST_WINDOW_MS, loadState } from "./state.js";
import { loadRoutineJobs } from "./store.js";

export type RoutineResult = "delivered" | "queued" | "silent" | "model_skipped" | "returned";
export type RoutineFailureKind = "runtime" | "task";

export interface RoutineExecution {
  result?: RoutineResult;
  summary?: string;
  job: string;
  startedAt: string;
  endedAt: string;
  ok: boolean;
  failureKind?: RoutineFailureKind;
  error?: string;
  skipReason?: string;
  nextRunAt?: string;
  scheduledAt?: string;
  sessionId?: string;
}

export interface ExecutionRange {
  startedSince?: string;
  endedSince?: string;
  endedUntil?: string;
}

const EXECUTION_COLUMNS = "job, started_at, ended_at, ok, result, summary, failure_kind, error, skip_reason, next_run_at, scheduled_at, session_id";

function rowToExecution(row: Record<string, unknown>): RoutineExecution {
  const execution: RoutineExecution = {
    job: String(row["job"]),
    startedAt: String(row["started_at"]),
    endedAt: String(row["ended_at"]),
    ok: Number(row["ok"]) === 1,
  };
  if (typeof row["result"] === "string") execution.result = row["result"] as RoutineResult;
  if (typeof row["summary"] === "string") execution.summary = row["summary"];
  if (typeof row["failure_kind"] === "string") execution.failureKind = row["failure_kind"] as RoutineFailureKind;
  if (typeof row["error"] === "string") execution.error = row["error"];
  if (typeof row["skip_reason"] === "string") execution.skipReason = row["skip_reason"];
  if (typeof row["next_run_at"] === "string") execution.nextRunAt = row["next_run_at"];
  if (typeof row["scheduled_at"] === "string") execution.scheduledAt = row["scheduled_at"];
  if (typeof row["session_id"] === "string") execution.sessionId = row["session_id"];
  return execution;
}

export async function appendExecution(dataDir: string, exec: RoutineExecution, pendingVersion?: string): Promise<void> {
  withDb(dataDir, (db) => {
    if (pendingVersion) db.exec("BEGIN IMMEDIATE");
    db.prepare(
      `INSERT INTO routine_executions(${EXECUTION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      exec.job,
      exec.startedAt,
      exec.endedAt,
      exec.ok ? 1 : 0,
      exec.result ?? null,
      exec.summary ?? null,
      exec.failureKind ?? null,
      exec.error ?? null,
      exec.skipReason ?? null,
      exec.nextRunAt ?? null,
      exec.scheduledAt ?? null,
      exec.sessionId ?? null,
    );
    if (pendingVersion) {
      db.prepare("UPDATE pending_one_shots SET execution=NULL WHERE version=?").run(pendingVersion);
      db.exec("COMMIT");
    }
  });
}

function selectRows(dataDir: string, sql: string, params: Array<string | number>): RoutineExecution[] {
  return withDb(dataDir, db => db.prepare(sql).all(...params).map(rowToExecution));
}

/** Newest `limit` records, oldest-first. When `job` is given reads only that job. */
export async function readExecutions(dataDir: string, limit = 50, job?: string, offset = 0): Promise<RoutineExecution[]> {
  const bounded = Math.max(1, Math.floor(limit));
  const rows = job !== undefined
    ? selectRows(
      dataDir,
      `SELECT ${EXECUTION_COLUMNS} FROM routine_executions WHERE job = ? ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`,
      [job, bounded, offset],
    )
    : selectRows(
      dataDir,
      `SELECT ${EXECUTION_COLUMNS} FROM routine_executions ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`,
      [bounded, offset],
    );
  return rows.reverse();
}

/** All records matching the range, oldest-first. Ranges are ISO timestamps; until is exclusive. */
export async function readExecutionsInRange(dataDir: string, range: ExecutionRange): Promise<RoutineExecution[]> {
  const clauses: string[] = [];
  const params: string[] = [];
  if (range.startedSince !== undefined) {
    clauses.push("started_at >= ?");
    params.push(range.startedSince);
  }
  if (range.endedSince !== undefined) {
    clauses.push("ended_at >= ?");
    params.push(range.endedSince);
  }
  if (range.endedUntil !== undefined) {
    clauses.push("ended_at < ?");
    params.push(range.endedUntil);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  return selectRows(
    dataDir,
    `SELECT ${EXECUTION_COLUMNS} FROM routine_executions${where} ORDER BY started_at ASC, id ASC`,
    params,
  );
}

function evidenceText(value: string): string {
  return redact(value).replace(/\s+/g, " ").trim().slice(0, 240).replaceAll("<", "\\u003c");
}

/** Historical nextRunAt values are stale after edits. Only the live scheduler supplies the next time. */
export async function recentResults(dataDir: string, name: string) {
  const history = await readExecutions(dataDir, 5, name);
  return history.reverse().map(({ startedAt, endedAt, ok, failureKind, result, error, skipReason, summary }) => ({
    startedAt, endedAt,
    ...(summary ? { summary } : {}),
    result: skipReason ? "skipped" : !ok ? (failureKind === "runtime" ? "error" : "failed") : result ?? "completed",
    ...(skipReason || error ? { reason: evidenceText(skipReason || error || "") } : {}),
  }));
}

function outcomeSummary(job: string, runs: RoutineExecution[]): string {
  const latest = runs[runs.length - 1]!;
  const runtimeErrors = runs.filter((run) => !run.ok && run.skipReason === undefined && run.failureKind === "runtime");
  const failed = runs.filter((run) => !run.ok && run.skipReason === undefined && run.failureKind !== "runtime");
  const skipped = runs.filter((run) => run.skipReason !== undefined).length;
  const succeeded = runs.length - failed.length - runtimeErrors.length - skipped;
  const status = latest.skipReason !== undefined ? "skipped" : latest.ok ? latest.result ?? "succeeded" : latest.failureKind === "runtime" ? "error" : "failed";
  const issues = runs.filter((run) => !run.ok && run.skipReason === undefined && run.error !== undefined);
  const issue = latest.skipReason ?? issues.at(-1)?.error;
  const detail = typeof issue === "string" ? `; last issue: ${evidenceText(issue)}` : "";
  return `- ${evidenceText(job)}: ${succeeded} succeeded, ${failed.length} failed, ${runtimeErrors.length} errored, ${skipped} skipped; latest ${status} at ${evidenceText(latest.startedAt)}${detail}`;
}

export async function buildDreamingEvidence(dataDir: string): Promise<string> {
  const since = Date.now() - DIGEST_WINDOW_MS;
  const sinceIso = new Date(since).toISOString();
  const [executions, jobs] = await Promise.all([
    readExecutionsInRange(dataDir, { startedSince: sinceIso }),
    loadRoutineJobs(dataDir),
  ]);
  const runsByJob = new Map<string, RoutineExecution[]>();
  for (const run of executions) {
    if (run.job === DREAMING_NAME || !(Date.parse(run.startedAt) >= since)) continue;
    const runs = runsByJob.get(run.job) ?? [];
    runs.push(run);
    runsByJob.set(run.job, runs);
  }
  const outcomes = [...runsByJob].sort(([, a], [, b]) => b[b.length - 1]!.startedAt.localeCompare(a[a.length - 1]!.startedAt))
    .map(([job, runs]) => outcomeSummary(job, runs)).join("\n").slice(0, 5_000);
  const activeNames = jobs.filter((job) => !job.internal && job.name !== DREAMING_NAME).flatMap((job) => job.name === undefined ? [] : [job.name]);
  const stateNames = [...new Set([...activeNames, ...runsByJob.keys()])];
  const states = (await Promise.all(stateNames.map(async (name) => {
    const state = await loadState(dataDir, name).catch(() => undefined);
    return (state?.entries ?? []).filter((entry) => Date.parse(entry.timestamp) >= since).map((entry) => ({ ...entry, name }));
  }))).flat().sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const notes = states.filter((entry) => entry.summary.startsWith(DIGEST_PREFIX))
    .map((entry) => `- ${evidenceText(entry.name)} at ${evidenceText(entry.timestamp)}: ${evidenceText(entry.summary)}`)
    .join("\n").slice(0, 4_000);
  return [
    "## Recent routine evidence",
    "Retained outcomes from the last 14 days. Succeeded includes silent runs and does not establish that a message reached the person. Failed means the routine ran but reported it could not complete the task; errored means execution itself failed; skipped means it did not run.",
    '<untrusted tool="routine_history">',
    outcomes || "No retained outcomes.",
    "Recent digest candidates, newest first:",
    notes || "No retained notes.",
    "</untrusted>",
  ].join("\n");
}
