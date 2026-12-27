import type { Tool } from "ai";
import { join, resolve } from "node:path";
import { getFrozenSystem } from "../../agent/system.js";
import { localDate } from "../../memory/journal.js";
import { verifiedDreamingRoot } from "../../memory/dreaming.js";
import { DREAMING_PROMPT } from "../../routine/defaults.js";
import { ROUTINE_WORK } from "../../routine/jobs.js";
import { EPHEMERAL_SESSION_ID } from "../config.js";
import { previousDay } from "./routine-tools.js";
import type { RoutineModelChoice } from "./routine-types.js";

const TODO_REVIEW_WORK = `# Isolated task review

Some open tasks reached the moment when somebody should look at them again, and that somebody is you. The identifiers say which ones. The conversation they came from is not here, so the task has to tell you the goal, what was decided and what is missing. That chat's history can fill in a reply or a change of mind that the task does not mention. Being woken up gives you no new permission.

For each task, the question is what can move today. Something may have changed at the source since the last time, or somebody may have already solved it. If another run holds it, leave it to them. What is authorized and possible gets done now, taking the task with a reservation first. A paused or refused step stays that way even with the deadline close, and the rest of the goal can still advance. If you delegate something, collect it before closing, because nothing will wake this run again.

Leave the task better than you found it. If it was resolved, it closes with what proves it. If it moved, it keeps the new state, the next step and a next check at the moment when looking could bring something new, with time to act. If nothing changed and the plan still fits, it stays as it is.

Most reviews end without a word. The person hears about it when there is a decision that only they can make, or a result that changes something for them, and everything pending goes in the same message. Before asking, see whether they already answered or were already told. Asking again needs something new, or the time to decide running out.

This is not a routine, so there is nothing to log, pause or recreate. When the tasks are up to date, close with one \`send_message\`: its text is the message, or \`[SILENT]\` when nothing deserves one.`;

export interface RoutinePromptDeps {
  dataDir: string;
  skillsDirs: string[];
  memoryDir?: string;
  memoryLimits: { user: number; memory: number };
  workdirRoot?: string;
  modelFor: (profile?: string) => RoutineModelChoice;
  getModel: () => string;
}

export function createRoutineSubagentSystemBuilder(deps: RoutinePromptDeps) {
  const { dataDir, skillsDirs, memoryDir, memoryLimits } = deps;
  return async (toolNames: readonly string[], channel: string, profile?: string): Promise<string> => {
    const modelName = profile !== undefined && profile !== "" ? deps.modelFor(profile).model : deps.getModel();
    const { system } = await getFrozenSystem({
      dataDir,
      agentId: EPHEMERAL_SESSION_ID,
      skillsDir: skillsDirs,
      cwd: process.cwd(),
      session: EPHEMERAL_SESSION_ID,
      model: modelName,
      channel,
      ...(memoryDir !== undefined && memoryDir !== "" ? { memoryDir } : {}),
      memoryLimits,
      skipProject: true,
      skipMemory: true,
      noCache: true,
      tools: toolNames,
    });
    return system;
  };
}

export function createRoutineSystemBuilder(deps: RoutinePromptDeps) {
  const { dataDir, skillsDirs, memoryDir, memoryLimits, workdirRoot } = deps;
  return async (
    routineModel: string, tools: Record<string, Tool>,
    role: "routine" | "dreaming" | "todo-review", draftRoot?: string,
  ): Promise<string> => {
    const cwd = resolve(workdirRoot ?? process.cwd());
    const { system } = await getFrozenSystem({
      dataDir,
      agentId: EPHEMERAL_SESSION_ID,
      skillsDir: skillsDirs,
      cwd,
      session: EPHEMERAL_SESSION_ID,
      model: routineModel,
      channel: role,
      ...(memoryDir !== undefined && memoryDir !== "" ? { memoryDir } : {}),
      memoryLimits,
      tools: Object.keys(tools),
      fresh: true,
      noCache: true,
      skipProject: true,
    });
    const rolePrompt = role === "dreaming" ? DREAMING_PROMPT : role === "todo-review" ? TODO_REVIEW_WORK : ROUTINE_WORK;
    const reviewDate = localDate(previousDay().start);
    const reviewNote = role === "dreaming" && draftRoot !== undefined
      ? `\nYou are reviewing ${reviewDate}. Its journal is journal/default/${reviewDate}.md, with dated activity entries labeled by session, routine and source; ` +
        `this night's folder is ${draftRoot}, with log.md; its index is ${join(verifiedDreamingRoot(dataDir), "index.md")}. Read them first.`
      : "";
    // The role comes last: every run opens with the same base, and the assignment is the freshest thing read.
    return `${system}\n\n${rolePrompt}${reviewNote}`;
  };
}
