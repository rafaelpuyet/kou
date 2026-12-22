import { currentRunScope } from "../tools/run-scope.js";
import { DREAMING_NAME } from "./defaults.js";
import { listSessions } from "../session/index.js";
import { readExecutions } from "./executions.js";
import { repairRoutinePath } from "./path-repair.js";
import type { RoutineJobDef } from "./jobs.js";
import type { RoutineJobRecord } from "./store.js";
import type { RoutineJobToolDeps } from "./tool-schema.js";
import type { Input } from "./tool-schema.js";

export function isDreamingRun(records: readonly RoutineJobRecord[]): boolean {
  return currentRunScope()?.routineName === DREAMING_NAME
    && records.some((record) => record.name === DREAMING_NAME && record.system === true);
}

export async function repairPathFromInput(deps: RoutineJobToolDeps, current: RoutineJobRecord, input: Input, now: string) {
  const { oldPath, newPath, summary, expectedUpdatedAt } = input;
  if (oldPath === undefined || newPath === undefined || !summary?.trim() || expectedUpdatedAt === undefined) {
    throw new Error("A path repair needs both paths, supporting evidence, and updatedAt from the current routine.");
  }
  if (deps.readableRepairPath === undefined) throw new Error("Path verification is unavailable in this context.");
  const [execution] = await readExecutions(deps.dataDir, 1, current.name);
  return repairRoutinePath(current, { oldPath, newPath, summary: summary.trim(), expectedUpdatedAt }, execution, deps.readableRepairPath, now);
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function resolveRoutineSession(dataDir: string, requested: string): { id: string } | { error: string } {
  const wanted = requested.trim();
  if (wanted === "") return { error: "missing sessionId: pass a chat session id from sessions" };
  const sessions = listSessions(dataDir);
  const match = sessions.find((session) => session.id === wanted);
  if (match === undefined) return { error: `unknown session id: ${wanted}` };
  return { id: match.id };
}

export function systemRoutineRejection(name: string, verb: string): string {
  return `"${name}" is a system routine and cannot be ${verb} — system routines are always active.`;
}

/** The live tool requires a meaningful prompt even though old definitions are still loadable. */
export function assertPromptUsable(def: RoutineJobDef): void {
  if (def.noAgent === true || def.message !== undefined || def.view !== undefined) return;
  // Hybrid mode: script with no prompt is valid (prompt comes from script output at runtime).
  if (typeof def.script === "string" && def.script.trim() !== "") return;
  const hasSkills = Array.isArray(def.skills) && def.skills.length > 0;
  const promptOk = typeof def.prompt === "string" && def.prompt.trim().length >= 8;
  if (!promptOk && !hasSkills) {
    throw new Error("prompt cannot be empty");
  }
}

