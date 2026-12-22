import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ModelMessage } from "ai";
import { rehydrateMedia, sanitizeValue } from "../llm/messages.js";
import { withDb } from "../session/store.js";
import { resumeMessages, type SavedCall } from "../llm/resume.js";
import type { RoutineJobRecord } from "./store.js";
import type { RoutineLogStatus } from "./state.js";

type Phase = "new" | "script_running" | "script_done" | "model" | "output" | "delivering" | "complete";
const manualRuns = new Set<string>();

function manualKey(dataDir: string, job: string): string { return `${resolve(dataDir)}\0${job}`; }

export function manualRoutineRunning(dataDir: string, job: string): boolean {
  return manualRuns.has(manualKey(dataDir, job));
}

export function startManualRoutine(dataDir: string, job: string): boolean {
  const key = manualKey(dataDir, job);
  if (manualRuns.has(key)) return false;
  manualRuns.add(key);
  return true;
}

export function endManualRoutine(dataDir: string, job: string): void {
  manualRuns.delete(manualKey(dataDir, job));
}

export interface RoutineReport {
  tools?: string[];
  summary?: string;
  status?: RoutineLogStatus;
}

export interface RoutineSession {
  scheduledAt?: string;
  modelFailures?: number;
  deliveryFailures?: number;
  retryAt?: number;
  report?: RoutineReport;
  id: string;
  job: string;
  phase: Phase;
  scriptOutput?: string;
  scriptFailed?: boolean;
  userMessage?: string;
  messages?: ModelMessage[];
  calls?: SavedCall[];
  output?: string;
  definition?: RoutineJobRecord;
  origin?: "scheduled" | "manual";
  /** Notification case a notification-driven run is handling, kept to resume it. */
  notification?: { id: string; revision: number };
}

export function latestRoutineSession(dataDir: string, job: string, activeOnly = false): RoutineSession | undefined {
  return withDb(dataDir, (db) => {
    const query = activeOnly
      ? "SELECT state FROM routine_sessions WHERE job = ? AND active = 1 ORDER BY rowid DESC LIMIT 1"
      : "SELECT state FROM routine_sessions WHERE job = ? ORDER BY rowid DESC LIMIT 1";
    const row = db.prepare(query).get(job) as { state: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.state) as RoutineSession;
  });
}

export function activeRoutineSession(dataDir: string, job: string): RoutineSession | undefined {
  return latestRoutineSession(dataDir, job, true);
}

export function notificationSession(dataDir: string, job: string, marker: { id: string; revision: number }): RoutineSession | undefined {
  return withDb(dataDir, (db) => {
    const row = db.prepare(`SELECT state FROM routine_sessions WHERE job = ?
      AND json_extract(state, '$.notification.id') IS NOT NULL
      AND json_extract(state, '$.notification.id') = ?
      AND json_extract(state, '$.notification.revision') = ?
      ORDER BY rowid DESC LIMIT 1`).get(job, marker.id, marker.revision) as { state: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.state) as RoutineSession;
  });
}

export function listActiveRoutineSessions(dataDir: string): RoutineSession[] {
  return withDb(dataDir, (db) => {
    const rows = db.prepare("SELECT state FROM routine_sessions WHERE active = 1 ORDER BY rowid").all() as Array<{ state: string }>;
    return rows.map((row) => JSON.parse(row.state) as RoutineSession);
  });
}

export function saveRoutineSession(dataDir: string, session: RoutineSession): void {
  withDb(dataDir, (db) => {
    db.prepare("INSERT INTO routine_sessions(id, job, state, active) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, active = excluded.active")
      .run(session.id, session.job, JSON.stringify(sanitizeValue(session)), session.phase === "complete" ? 0 : 1);
  });
}

export function beginRoutineSession(dataDir: string, job: string, definition?: RoutineJobRecord, origin: "scheduled" | "manual" = "scheduled", notification?: RoutineSession["notification"]): RoutineSession {
  const session: RoutineSession = { id: `routine-${randomUUID()}`, job, phase: "new", origin, ...(notification ? { notification } : {}), ...(definition !== undefined ? { definition } : {}) };
  saveRoutineSession(dataDir, session);
  return session;
}

export function resumeRoutineMessages(session: RoutineSession): ModelMessage[] {
  const saved = session.messages === undefined ? [] : (rehydrateMedia(session.messages) as ModelMessage[]);
  return resumeMessages(saved, session.calls ?? []);
}

export function saveRoutineCall(dataDir: string, session: RoutineSession, call: { toolCallId: string; toolName: string; input: unknown }): void {
  session.calls ??= [];
  session.calls.push({ id: call.toolCallId, name: call.toolName, input: call.input });
  saveRoutineSession(dataDir, session);
}

export function finishRoutineCall(dataDir: string, session: RoutineSession, output: { toolCallId: string; type: string; output?: unknown; error?: unknown }): void {
  const call = session.calls?.find((item) => item.id === output.toolCallId);
  if (call === undefined) return;
  if (output.type === "tool-error") call.error = output.error instanceof Error ? output.error.message : String(output.error);
  else call.result = output.output ?? null;
  saveRoutineSession(dataDir, session);
}
