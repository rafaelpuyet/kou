import type { Schedule } from "./registry.js";
import type { RoutineNotifications } from "./notifications-config.js";

export interface RoutineView {
  title: string;
  code: string;
  format: "html" | "svg";
}

export interface RoutineJobDef {
  name?: string;
  title?: string;
  schedule: Schedule;
  prompt: string;
  /** Ready-to-deliver text for a one-shot without a model or script. */
  message?: string;
  /** Prepared visual card delivered by a one-shot instead of text. */
  view?: RoutineView;
  /** Internal note stored with the delivered message; never shown to the user. */
  context?: string;
  skills?: string[];
  /** Pre-run shell script; its stdout is injected as prompt context. */
  script?: string;
  /** No LLM: stdout is delivered verbatim (requires `script`). */
  noAgent?: boolean;
  notifications?: RoutineNotifications;
  stateMaxEntries?: number;
  /** In-process code with no prompt payload: never runs through the agent. */
  internal?: boolean;
  /** Chat session that owns this routine's delivery, reflection and journal. Absent on system routines. */
  sessionId?: string;
  /** Named model profile this routine runs with; absent = the default model. */
  profile?: string;
}

export interface ResolvedRoutineSkill {
  name: string;
  content: string;
  config?: string;
}

export type RoutineSkillResolver = (
  name: string,
) => Promise<{ name: string; content: string }> | { name: string; content: string };

export type RoutineSkillConfigReader = (name: string) => Promise<string | null> | string | null;

