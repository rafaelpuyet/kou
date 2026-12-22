import type { Channel } from "../../gateway/index.js";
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
