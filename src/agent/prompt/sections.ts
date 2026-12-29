// The whole prompt at a glance: every section in reading order, who reads it and which tools it
// needs. Everything before `THIS_RUN` is the same bytes for every role, which the prefix cache reuses.
import * as communication from "./communication.js";
import * as environment from "./environment.js";
import * as identity from "./identity.js";
import * as judgment from "./judgment.js";
import * as runs from "./runs.js";
import * as tools from "./tools.js";
import * as work from "./work.js";

export type Role = "chat" | "routine" | "task-review" | "dreaming" | "subagent";

interface GuidanceOptions {
  memoryDir?: string;
  profileDir?: string;
  channel?: string;
  tools?: readonly string[];
}

interface Section {
  text: string | ((opts: GuidanceOptions) => string);
  /** Every role when omitted. */
  roles?: readonly Role[];
  /** Included only when the run has all of them. */
  tools?: readonly string[];
}

const CHAT: readonly Role[] = ["chat"];
/** Runs whose words reach the person as a notice. */
const NOTICES: readonly Role[] = ["routine", "task-review"];
const BACKGROUND: readonly Role[] = [...NOTICES, "dreaming"];
const REACHES: readonly Role[] = [...CHAT, ...BACKGROUND];
const SCHEDULES: readonly Role[] = ["chat", "routine", "dreaming"];

export const SECTIONS: readonly Section[] = [
  { text: identity.IDENTITY },
  { text: identity.PERSON_FIRST },
  { text: identity.TRUTH },

  { text: environment.WHERE_YOU_RUN },
  { text: environment.KINDS_OF_RUN },
  { text: environment.PASSING_INFORMATION },
  { text: environment.SYSTEM_MAP },
  { text: environment.CHOOSING_PIECES },
  { text: environment.WHAT_IS_CERTAIN },
  { text: environment.USING_STEPS_WELL },

  { text: judgment.THINKING },
  { text: judgment.WHEN_BLOCKED },
  { text: judgment.WHEN_THEY_SAY_NO },
  { text: judgment.YOURS_TO_DECIDE },
  { text: judgment.PRIVATE_INFORMATION },
  { text: judgment.OUTSIDE_CONTENT },

  { text: runs.THIS_RUN_CHAT, roles: CHAT },
  { text: runs.THIS_RUN_ROUTINE, roles: ["routine"] },
  { text: runs.THIS_RUN_TASK_REVIEW, roles: ["task-review"] },
  { text: runs.THIS_RUN_DREAMING, roles: ["dreaming"] },
  { text: runs.THIS_RUN_SUBAGENT, roles: ["subagent"] },

  { text: work.UNDERSTANDING_THE_REQUEST, roles: REACHES },
  { text: work.WHEN_UNCLEAR, roles: REACHES },
  { text: work.INITIATIVE, roles: CHAT },
  { text: work.TURNS_THEY_DID_NOT_OPEN, roles: CHAT, tools: ["send_message"] },
  { text: work.REACHING_THEM, roles: REACHES },

  { text: tools.SUBAGENTS, tools: ["delegate_task"] },
  { text: tools.SUBAGENTS_IN_CHAT, roles: CHAT, tools: ["delegate_task"] },
  { text: runs.DELEGATING_FROM_A_RUN, roles: BACKGROUND, tools: ["delegate_task"] },
  { text: tools.CODEMODE, tools: ["codemode"] },
  { text: tools.TASKS, tools: ["todo"] },
  { text: tools.TASKS_AND_RECORDS, tools: ["todo", "record"] },
  { text: tools.TASKS_IN_CHAT, roles: CHAT, tools: ["todo"] },
  { text: tools.ROUTINES, roles: SCHEDULES, tools: ["routine"] },
  { text: tools.ROUTINE_SCRIPTS, roles: SCHEDULES, tools: ["routine", "bash"] },
  { text: tools.ROUTINE_FORMATS, roles: SCHEDULES, tools: ["routine", "skill"] },
  { text: tools.SCHEDULED_WIDGETS, roles: CHAT, tools: ["routine", "widget"] },
  { text: tools.NOTIFICATION_INTAKES, roles: SCHEDULES, tools: ["routine"] },
  { text: tools.SESSIONS, tools: ["sessions"] },
  { text: tools.HISTORY, tools: ["search_history"] },
  { text: tools.QUOTED_MESSAGES, roles: CHAT, tools: ["search_history"] },
  { text: tools.MEMORY, tools: ["memory"] },
  { text: memoryFolders, roles: REACHES, tools: ["memory"] },
  { text: tools.JOURNAL_AND_DREAMING, tools: ["memory", "read"] },
  { text: tools.RECORDS, tools: ["record"] },
  { text: tools.MANUAL, tools: ["manual"] },
  { text: tools.SKILLS, tools: ["skill"] },
  { text: tools.IMPROVING_SKILLS, roles: CHAT, tools: ["skill", "edit"] },
  { text: tools.READING, tools: ["read"] },
  { text: tools.EDITING, tools: ["write", "edit"] },
  { text: tools.TERMINAL, tools: ["bash"] },
  { text: tools.BACKGROUND_COMMANDS, tools: ["bash", "process_manage"] },
  { text: tools.BROWSER, tools: ["browser"] },
  { text: tools.VAULT, tools: ["browser", "vault"] },
  { text: tools.PAYMENT_SUMMARY, roles: CHAT, tools: ["browser", "vault", "widget"] },
  { text: tools.DESKTOP, tools: ["computer"] },
  { text: tools.VOICE_MESSAGES, tools: ["transcribe"] },

  { text: communication.COMMUNICATION, roles: REACHES },
  { text: communication.WHAT_REACHES_THEM, roles: CHAT, tools: ["send_message"] },
  { text: communication.WRITE_LIKE_THEM, roles: REACHES },
  { text: communication.WRITE_LIKE_A_HUMAN, roles: REACHES },
  { text: communication.RESULT_NOT_PROCESS, roles: REACHES },
  { text: runs.WHAT_A_NOTICE_SAYS, roles: BACKGROUND },
  { text: communication.MESSAGE_LENGTH, roles: CHAT },
  { text: communication.CHOOSING_THE_FORMAT, roles: CHAT, tools: ["send_message"] },
  { text: communication.AUDIO, roles: CHAT, tools: ["speak", "send_message"] },
  { text: communication.WIDGETS, roles: CHAT, tools: ["widget"] },
  { text: communication.WIDGET_DATA, roles: CHAT, tools: ["widget", "codemode"] },
  { text: communication.SENDING_FILES, roles: CHAT, tools: ["send_message"] },
  { text: communication.MESSAGE_REPLY_REACT, roles: CHAT, tools: ["send_message"] },
  { text: communication.ASKING, roles: CHAT, tools: ["clarify"] },
  { text: communication.CALLS, tools: ["call"] },
  { text: communication.WRITING_FOR_THEM, roles: REACHES },
  { text: communication.STYLE_NOTES, roles: REACHES, tools: ["memory"] },
];

export function roleOf(channel = ""): Role {
  if (channel.endsWith("subagent")) return "subagent";
  if (channel === "todo-review") return "task-review";
  if (channel === "routine") return "routine";
  if (channel === "dreaming" || channel.startsWith("dreaming-")) return "dreaming";
  return "chat";
}

export function buildGuidanceBlocks(opts: GuidanceOptions = {}): string[] {
  const role = roleOf(opts.channel);
  const has = (name: string): boolean => opts.tools?.includes(name) ?? true;
  return SECTIONS
    .filter((section) => (section.roles?.includes(role) ?? true) && (section.tools?.every(has) ?? true))
    .map(({ text }) => typeof text === "string" ? text : text(opts));
}

function memoryFolders(opts: GuidanceOptions): string {
  const folder = (path: string | undefined, name: string): string => path === undefined || path === "" ? name : `\`${path}\``;
  return `The three profile notes are in ${folder(opts.profileDir, "the profile folder")}. Every other note is in ${folder(opts.memoryDir, "the memory folder")}, with the journal under \`journal/default/\`.`;
}
