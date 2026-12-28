import { randomUUID } from "node:crypto";
import type { Channel, Gateway } from "../../gateway/index.js";
import { ServerShutdownInterrupt, SupersededInterrupt } from "../../gateway/gateway-notices.js";
import { DEFAULT_MODEL_PROFILE_ID } from "../../llm/model-profiles.js";
import { log } from "../../logger.js";
import type { WakeAgent } from "../../routine/script-failure.js";
import { getSession } from "../../session/index.js";
import { isProviderFailure, type ProfileHealth } from "../models/profile-health.js";
import type { RoutineModelChoice } from "./routine-types.js";
import type { RoutineRunnerDeps } from "../../routine/runner.js";

export const ROUTINE_EXCLUDED_TOOL_NAMES: readonly string[] = [
  "clarify", "send_message",
];

export function withoutRoutineTools<T>(tools: Record<string, T>): Record<string, T> {
  const out = { ...tools };
  for (const name of ROUTINE_EXCLUDED_TOOL_NAMES) delete out[name];
  return out;
}

export function previousDay(now = new Date()) {
  const midnight = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  return { start: midnight(-1), end: midnight(0) };
}

interface RoutineNotifyDeps {
  /** The phone when the instance chose its own channel: the result arrives as a session message. */
  push?: Pick<Channel, "send"> & Partial<Pick<Channel, "showView">>;
  recordNotice: (text: string, sessionId?: string) => Promise<void>;
}

export function createRoutineNotify(deps: RoutineNotifyDeps): NonNullable<RoutineRunnerDeps["notify"]> {
  return async (text, target) => {
    const sessionId = target?.sessionId;
    const route = sessionId === undefined ? {} : { sessionId };
    const view = target?.view;
    const content = view?.title ?? text;
    if (deps.push === undefined) {
      await deps.recordNotice(content, sessionId);
      return { status: "delivered" };
    }
    if (view && deps.push.showView) {
      await deps.push.showView({ ...view, ...route });
    } else {
      const status = await deps.push.send({ user: "owner", channel: "push", text: content, ...route });
      if (status === "queued" || status === "failed") return { status };
    }
    try {
      await deps.recordNotice(content, sessionId);
      return { status: "delivered" };
    } catch (err) {
      return { status: "delivered", error: err instanceof Error ? err.message : String(err) };
    }
  };
}

interface AgentWakerDeps {
  dataDir: string;
  gateway: Gateway;
  channel: string;
  modelFor: (profile?: string) => RoutineModelChoice;
  health?: ProfileHealth | undefined;
}

export function createAgentWaker({ dataDir, gateway, channel, modelFor, health }: AgentWakerDeps): WakeAgent {
  return async (sessionId, text, started) => {
    const saved = getSession(dataDir, sessionId)?.modelProfile || DEFAULT_MODEL_PROFILE_ID;
    const chosen = modelFor(saved);
    if (chosen.modelError !== undefined || health?.isDown(chosen.profile ?? saved)) return false;
    try {
      await gateway.schedule({ id: randomUUID(), user: "system", channel, sessionId, name: "routine", text }, undefined, async () => {
        started();
        return true;
      });
      return true;
    } catch (error) {
      // A shutdown keeps the turn's checkpoint, and the next start resumes it.
      if (error instanceof ServerShutdownInterrupt) return true;
      log.warn(`[routine] review of a broken script ended with error: ${error instanceof Error ? error.message : String(error)}`);
      return !(error instanceof SupersededInterrupt) && !isProviderFailure(error);
    }
  };
}
