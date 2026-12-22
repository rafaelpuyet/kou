import { classifyTurnErrorText, type TurnError } from "../gateway/turn-error.js";
import type { RoutineRunnerDeps } from "./runner-types.js";
import { routineJobVersion, type RoutineJobRecord } from "./store.js";
import { activeRoutineSession, saveRoutineSession } from "./sessions.js";
import type { RoutineSession } from "./sessions.js";

export function getMainModel(deps: RoutineRunnerDeps): string {
  const target = deps.mainModel;
  const v = typeof target === "function" ? target() : target;
  return (v ?? "").trim();
}

/** A run failure, as an event: there is no own request to repeat from the thread, so
 * the only useful way out is changing the model. */
export function routineFailure(message: string): TurnError {
  const error = classifyTurnErrorText(message);
  return { ...error, retryable: false, actions: error.actions.includes("model") ? ["model"] : [] };
}

export function recoverableRoutineSession(dataDir: string, job: RoutineJobRecord): RoutineSession | undefined {
  if (job.name === undefined) return undefined;
  const prior = activeRoutineSession(dataDir, job.name);
  if (prior === undefined) return undefined;
  const previous = prior.definition;
  const oneShotChanged = previous !== undefined && (previous.schedule.kind === "once" || job.schedule.kind === "once")
    && routineJobVersion(previous) !== routineJobVersion(job);
  if (oneShotChanged) {
    saveRoutineSession(dataDir, { ...prior, phase: "complete" });
    return undefined;
  }
  return prior;
}

