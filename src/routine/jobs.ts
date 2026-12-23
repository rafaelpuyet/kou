import { parseRoutine } from "./routine-expr.js";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readSkill } from "../skills/index.js";
import { isValidSkillName } from "../skills/name.js";
import { primarySkillDir, productSkillsDir, skillsDirsFor, type SkillsPath } from "../skills/locate.js";
import { RoutineNotificationsSchema } from "./notifications-config.js";
import { validateView } from "../view/rules.js";
import { defaultSessionId, getSession } from "../session/index.js";
import { isValidModelProfileId } from "../llm/model-profiles.js";
import type {
  ResolvedRoutineSkill,
  RoutineJobDef,
  RoutineSkillConfigReader,
  RoutineSkillResolver,
  RoutineView,
} from "./jobs-types.js";

export type {
  RoutineJobDef,
  RoutineSkillConfigReader,
  RoutineSkillResolver,
  RoutineView,
} from "./jobs-types.js";

export function routineEmptyOutputReason(output: string): string | undefined {
  return output.trim() === "" ? "The routine returned no final response." : undefined;
}

interface RoutineSkillDeps {
  dataDir: string;
  skillsDir?: SkillsPath;
  readSkill?: RoutineSkillResolver;
  readConfig?: RoutineSkillConfigReader;
}

/** Injected dir wins (tests), else the profile's plus the shared/bundled fallback. */
function routineSkillsDir(deps: RoutineSkillDeps): SkillsPath {
  return deps.skillsDir ?? skillsDirsFor(deps.dataDir, productSkillsDir());
}

export function routineSkillResolver(deps: RoutineSkillDeps): RoutineSkillResolver {
  if (deps.readSkill !== undefined) return deps.readSkill;
  const dir = routineSkillsDir(deps);
  return (name: string) => readSkill(dir, name);
}

/** Trimmed; null when absent or empty. */
export function routineSkillConfigReader(deps: RoutineSkillDeps): RoutineSkillConfigReader {
  if (deps.readConfig !== undefined) return deps.readConfig;
  const dir = primarySkillDir(routineSkillsDir(deps));
  return async (name: string): Promise<string | null> => {
    try {
      const raw = await readFile(join(resolve(dir), name, "config.json"), "utf-8");
      return raw.trim() === "" ? null : raw.trim();
    } catch {
      return null;
    }
  };
}

export function isValidRoutineName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

function sanitizeName(name: string): string {
  if (!isValidRoutineName(name)) {
    throw new Error(`invalid name: ${name}`);
  }
  return name;
}

export function defineRoutineJob(def: RoutineJobDef): RoutineJobDef {
  const name = def.name ?? "";
  sanitizeName(name);
  const schedule = def.schedule;
  if (schedule.kind === "interval") {
    if (!Number.isFinite(schedule.ms) || schedule.ms <= 0) {
      throw new Error("interval ms must be > 0");
    }
  } else if (schedule.kind === "hourly") {
    if (!Number.isInteger(schedule.minute) || schedule.minute < 0 || schedule.minute > 59) {
      throw new Error("hourly minute must be 0-59");
    }
  } else if (schedule.kind === "daily") {
    if (!Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23) {
      throw new Error("daily hour must be 0-23");
    }
    if (!Number.isInteger(schedule.minute) || schedule.minute < 0 || schedule.minute > 59) {
      throw new Error("daily minute must be 0-59");
    }
  } else if (schedule.kind === "weekly") {
    if (!Number.isInteger(schedule.dayOfWeek) || schedule.dayOfWeek < 0 || schedule.dayOfWeek > 6) {
      throw new Error("weekly dayOfWeek must be 0-6");
    }
    if (!Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23) {
      throw new Error("weekly hour must be 0-23");
    }
    if (!Number.isInteger(schedule.minute) || schedule.minute < 0 || schedule.minute > 59) {
      throw new Error("weekly minute must be 0-59");
    }
  } else if (schedule.kind === "cron") {
    parseRoutine(schedule.expr);
  } else if (schedule.kind === "once") {
    const d = new Date(schedule.runAt);
    if (typeof schedule.runAt !== "string" || schedule.runAt.trim() === "" || Number.isNaN(d.getTime())) {
      throw new Error("once runAt must be an ISO timestamp");
    }
  } else if (schedule.kind === "events") {
    // No clock: the collector drives it.
  } else {
    throw new Error(`invalid schedule kind: ${(schedule as { kind: string }).kind}`);
  }
  const noAgent = def.noAgent === true;
  const script = typeof def.script === "string" ? def.script.trim() : "";
  const prompt = typeof def.prompt === "string" ? def.prompt.trim() : "";
  const profile = typeof def.profile === "string" ? def.profile.trim() : "";
  if (profile !== "" && !isValidModelProfileId(profile)) throw new Error(`invalid model profile: ${profile}`);
  const notifications = def.notifications === undefined ? undefined : RoutineNotificationsSchema.parse(def.notifications);
  if (notifications !== undefined && (schedule.kind === "once" || noAgent || def.message !== undefined || def.view !== undefined || def.internal)) {
    throw new Error("notifications need a recurring, model-driven routine");
  }
  if (def.skills) {
    if (!Array.isArray(def.skills)) throw new Error("skills must be array");
    for (const s of def.skills) {
      if (typeof s !== "string" || !isValidSkillName(s)) {
        throw new Error(`invalid skill name: ${s}`);
      }
    }
  }
  const hasSkills = Array.isArray(def.skills) && def.skills.length > 0;
  if (notifications?.target === "session") {
    if (prompt === "") throw new Error("a session-target notification needs a nonempty prompt for the bound chat");
    const incompatible = [
      ...(script !== "" ? ["script"] : []),
      ...(hasSkills ? ["skills"] : []),
      ...(profile !== "" ? ["profile"] : []),
    ];
    if (incompatible.length > 0) {
      throw new Error(`a session-target notification cannot use ${incompatible.join(", ")}: the bound chat uses its own model and skills`);
    }
  }
  if (def.message !== undefined) {
    if (typeof def.message !== "string" || def.message.trim() === "") throw new Error("message cannot be empty");
    if (schedule.kind !== "once" || prompt !== "" || script !== "" || noAgent || hasSkills || def.internal) {
      throw new Error("message requires a one-shot routine with no prompt, script, or skills");
    }
  }
  let view: RoutineView | undefined;
  if (def.view !== undefined) {
    if (def.message !== undefined) throw new Error("message and widget cannot both be set");
    const raw = def.view as { title?: unknown; code?: unknown; format?: unknown };
    if (raw.format !== "html" && raw.format !== "svg") throw new Error("widget format must be html or svg");
    if (typeof raw.title !== "string" || typeof raw.code !== "string") throw new Error("widget needs a title and code");
    const reason = validateView({ title: raw.title, code: raw.code });
    if (reason !== undefined) throw new Error(`invalid widget: ${reason}`);
    if (schedule.kind !== "once" || prompt !== "" || script !== "" || noAgent || hasSkills || def.internal) {
      throw new Error("widget requires a one-shot routine with no prompt, script, or skills");
    }
    view = { title: raw.title.trim(), code: raw.code, format: raw.format };
  }
  const context = typeof def.context === "string" ? def.context.trim() : "";
  if (context !== "") {
    if (def.message === undefined && view === undefined) throw new Error("context requires a one-shot message");
    if (context.length > 2000) throw new Error("context is too long");
  }
  if (noAgent && script === "") {
    throw new Error("noAgent requires a script");
  }
  // Payload rule: noAgent requires script. Non-noAgent requires EITHER prompt OR script
  // (or skills); internal jobs carry none (behavior is in code). Hybrid = script + no prompt.
  if (!def.internal && def.message === undefined && view === undefined && !noAgent && prompt === "" && script === "" && !hasSkills) {
    throw new Error("prompt cannot be empty");
  }
  const sessionId = typeof def.sessionId === "string" ? def.sessionId.trim() : "";
  if (sessionId !== "" && !/^[A-Za-z0-9_:-]{1,120}$/.test(sessionId)) throw new Error(`invalid session id: ${sessionId}`);
  const { profile: _rawProfile, ...restDef } = def;
  return {
    ...restDef,
    name,
    prompt,
    ...(view !== undefined ? { view } : {}),
    ...(sessionId !== "" && !def.internal ? { sessionId } : {}),
    ...(profile !== "" ? { profile } : {}),
    ...(script !== "" ? { script } : {}),
    ...(noAgent ? { noAgent: true } : {}),
    ...(notifications !== undefined ? { notifications } : {}),
    ...(def.internal === true ? { internal: true } : {}),
    ...(context !== "" ? { context } : {}),
    ...(typeof def.stateMaxEntries === "number" ? { stateMaxEntries: def.stateMaxEntries } : {}),
  };
}

/** Destination chat session of a routine: its bound session while it exists, else the default. */
export function routineSessionDestination(dataDir: string, sessionId: string | undefined): string {
  const wanted = (sessionId ?? "").trim();
  if (wanted !== "") {
    try {
      if (getSession(dataDir, wanted) !== undefined) return wanted;
    } catch {
      // Fall through to the default session.
    }
  }
  return defaultSessionId(dataDir);
}

/** The routine's own model profile, or the one active in its destination session. Undefined means
 *  the default, which every system routine uses. */
export function effectiveRoutineProfile(dataDir: string, job: { profile?: string; sessionId?: string; system?: boolean }): string | undefined {
  if (job.system === true) return undefined;
  return (job.profile ?? "").trim()
    || (getSession(dataDir, routineSessionDestination(dataDir, job.sessionId))?.modelProfile ?? "").trim()
    || undefined;
}

/** Prepared deliveries, plain scripts and cases handed to a chat never run a routine model. */
export function canChooseRoutineProfile(job: RoutineJobDef & { system?: boolean }): boolean {
  return job.system !== true && job.message === undefined && job.view === undefined
    && job.noAgent !== true && job.notifications?.target !== "session";
}

export async function resolveRoutineSkills(
  skills: string[] | undefined,
  resolver: RoutineSkillResolver,
  configReader?: RoutineSkillConfigReader,
): Promise<ResolvedRoutineSkill[]> {
  if (!skills || skills.length === 0) return [];
  const out: ResolvedRoutineSkill[] = [];
  for (const name of skills) {
    const res = await resolver(name);
    const cfg = configReader ? await configReader(name) : null;
    out.push({
      name: res.name,
      content: res.content,
      ...(cfg ? { config: cfg } : {}),
    });
  }
  return out;
}

export async function preflightRoutineSkills(
  skills: string[] | undefined,
  resolver: RoutineSkillResolver,
): Promise<{ ok: boolean; warning?: string }> {
  if (!skills || skills.length === 0) return { ok: true };
  for (const s of skills) {
    try {
      await resolver(s);
    } catch (err: unknown) {
      return { ok: false, warning: `blocked: ${(err as Error).message}` };
    }
  }
  return { ok: true };
}

export { ROUTINE_WORK } from "./jobs-prompts.js";
export {
  ROUTINE_CHAT_LIMIT,
  ROUTINE_LATE_HINT_MS,
  formatChatSnapshot,
  formatRoutineTiming,
  buildRoutineUserMessage,
} from "./jobs-message.js";
