import { log } from "../logger.js";
import { BackgroundCompactions } from "../agent/preflight.js";
import type { DelegateTaskDeps } from "./delegate-tools.js";

interface ActiveRun {
  controller: AbortController;
  name: string;
  /** Chat session that delegated the run. */
  sessionId: string;
}

/** Live runs by session: `send` and `finish` cut the one in flight (worker or reviewer). */
export const activeRuns = new Map<string, ActiveRun>();
export const compactions = new BackgroundCompactions();

const tasks = new Set<Promise<void>>();
export const stopping = new Error("Subagent paused for shutdown");

export function trackWorker(task: Promise<void>): void {
  tasks.add(task);
  void task.catch(error => log.error("[subagent] run failed", error)).finally(() => tasks.delete(task));
}

export function abortWorkers(): void {
  for (const { controller } of activeRuns.values()) controller.abort(stopping);
  compactions.cancelAll();
}

export async function drainWorkers(): Promise<void> {
  while (tasks.size) {
    abortWorkers();
    await Promise.allSettled([...tasks]);
  }
  await compactions.drain();
}

/** Snapshot of the subagents currently working, with the chat session that delegated them. */
export function activeSubagents(): Array<{ id: string; name: string; sessionId: string }> {
  return [...activeRuns.entries()].map(([id, run]) => ({ id, name: run.name, sessionId: run.sessionId }));
}

export function notifyActive(deps: DelegateTaskDeps): void {
  deps.onActiveChange?.(activeSubagents());
}
