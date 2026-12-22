// One-line preview of a tool call's primary argument for the live progress line (the phone's bubble):
// a per-tool argument map with a few special builders, falling back to common keys. Never throws.
import type { ProgressOutcome } from "@kou/protocol";
import { routineTitle } from "../routine/title.js";
import { basename } from "node:path";
import { clip, clipWords, oneLine } from "../text.js";

/** Detail cap for one preview; the progress line adds the emoji and name on top. */
const MAX_LEN = 60;
/** Hard cap for the whole progress line, emoji and tool name included. */
const LINE_MAX = 100;
const SEPARATOR = " \u00B7 ";
/** Primary-argument keys holding a filesystem path (previewed as its basename). */
const PATH_KEYS = new Set(["path", "file", "filename"]);

function pick(args: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (value !== undefined && value !== null && value !== "") return oneLine(value);
  }
  return "";
}

const PRIMARY_ARG: Record<string, string> = {
  read: "path",
  write: "path",
  edit: "path",
  bash: "command",
  search_files: "query",
  search_history: "keyword",
  skill: "name",
  delegate_task: "prompt",
  gmail: "query",
  calendar: "timeMin",
};

/** Tools whose own chat card covers the result, so their progress row would duplicate it. */
const SILENT_PROGRESS_TOOLS: ReadonlySet<string> = new Set(["clarify", "widget", "view"]);

export function isSilentToolProgress(tool: string): boolean {
  return SILENT_PROGRESS_TOOLS.has(tool);
}

/** Fallback order for tools with no curated key (unknown/MCP). */
const FALLBACK_KEYS = ["query", "keyword", "text", "command", "path", "url", "name", "prompt", "goal", "action", "question"];

/** Builders for tools whose primary arg is a combination or a non-standard key. */
const SPECIAL: Record<string, (args: Record<string, unknown>) => string> = {
  process_manage: (a) => [pick(a, "action"), clip(pick(a, "session_id"), 16)].filter(Boolean).join(" "),
  browser: (a) => [pick(a, "action"), clip(pick(a, "query", "url", "do", "ref", "question", "js", "selector", "value"), 60)].filter(Boolean).join(" "),
  gmail: (a) => [pick(a, "action"), clip(pick(a, "query", "q", "id"), 60)].filter(Boolean).join(" "),
  calendar: (a) => [pick(a, "action") || "events", clip(pick(a, "timeMin", "timeMax", "calendarId"), 60)].filter(Boolean).join(" "),
  routine: (a) => [pick(a, "action"), clip(routineTitle(pick(a, "name"), pick(a, "title")), 60)].filter(Boolean).join(" "),
  transcribe: (a) => {
    const file = pick(a, "path", "filename");
    return [file === "" ? "" : basename(file), pick(a, "language")].filter(Boolean).join(" ");
  },
};

/** Tools whose call carries a short description written for the person. */
const DESCRIBED = new Set(["bash"]);

export function buildToolPreview(toolName: string, args?: unknown): string {
  if (args === undefined || args === null || typeof args !== "object" || Array.isArray(args)) return "";
  const a = args as Record<string, unknown>;
  if (Object.keys(a).length === 0) return "";

  // The description is for the person; the raw command is read later, in the detail.
  if (DESCRIBED.has(toolName)) {
    const descrito = pick(a, "description");
    if (descrito !== "") return clipWords(descrito, MAX_LEN);
  }

  const special = SPECIAL[toolName];
  if (special !== undefined) return clipWords(special(a), MAX_LEN);

  const key = PRIMARY_ARG[toolName] ?? FALLBACK_KEYS.find((k) => a[k] !== undefined && a[k] !== null && a[k] !== "");
  if (key === undefined) return "";
  const value = a[key];
  const text = oneLine(Array.isArray(value) ? value[0] : value);
  if (text === "") return "";
  const shown = PATH_KEYS.has(key) ? basename(text) || text : text;
  return clipWords(shown, MAX_LEN);
}

/** One-line rendering `{emoji} *{tool}* \u00B7 {detail}`; an empty detail, or one repeating the tool name, drops the separator. */
export function formatToolProgress(toolName: string, detail: string): string {
  const head = toolHead(toolName);
  const text = oneLine(detail);
  if (text === "" || text === toolName) return head;
  const prefix = `${head}${SEPARATOR}`;
  const room = LINE_MAX - prefix.length;
  if (room < 2) return head;
  return `${prefix}${clipWords(text, Math.min(MAX_LEN, room))}`;
}

/** The `{emoji} *{tool}*` head; cropped only when an overlong name would alone break the line cap. */
function toolHead(toolName: string): string {
  const emoji = toolEmoji(toolName);
  const innerMax = LINE_MAX - emoji.length - 3; // space + two bold markers
  const inner = toolName.length <= innerMax ? toolName : clipWords(toolName, Math.max(1, innerMax));
  return `${emoji} *${inner}*`;
}

const TOOL_EMOJI: Record<string, string> = {
  read: "\u{1F4D6}",
  write: "\u{1F4DD}",
  edit: "\u270F\uFE0F",
  bash: "\u{1F4BB}",
  web_fetch: "\u{1F310}",
  web_search: "\u{1F50D}",
  search_files: "\u{1F50D}",
  search_history: "\u{1F50E}",
  routine: "\u23F0",
  transcribe: "\u{1F3A4}",
  process_manage: "\u2699\uFE0F",
  browser: "\u{1F310}",
  skill: "\u{1F9E9}",
  delegate_task: "\u{1F916}",
  gmail: "\u2709\uFE0F",
  calendar: "\u{1F4C5}",
};

export function toolEmoji(toolName: string): string {
  return TOOL_EMOJI[toolName] ?? "\u26A1";
}

const ROUTINE_OUTCOMES: Record<string, ProgressOutcome> = {
  edit: "routine-edited",
  pause: "routine-paused",
  resume: "routine-resumed",
  delete: "routine-deleted",
};

/** Only confirmed changes expose a short title. Never forward arbitrary tool results. */
export function toolProgress(tool: string, input: unknown, output: unknown) {
  const ordinary = { tool, detail: buildToolPreview(tool, input) };
  if (!output || typeof output !== "object" || !input || typeof input !== "object" || !("action" in input)) return ordinary;
  const result = output as Record<string, unknown>;
  if (result.ok !== true) return ordinary;
  const confirmed = (outcome: ProgressOutcome, title: unknown) =>
    typeof title === "string" && title.trim() ? { tool, outcome, detail: clip(oneLine(title), MAX_LEN) } : ordinary;
  if (tool === "todo" && input.action === "add" && result.created) {
    const item = result.item;
    if (item && typeof item === "object" && "title" in item) return confirmed("task-created", item.title);
  }
  if (tool === "todo" && input.action === "delete" && result.deleted && result.closed_logged === true) {
    return confirmed("task-closed", result.title);
  }
  if (tool === "routine") {
    if (input.action === "create" && typeof result.created === "string") {
      const job = result.job;
      const title = job && typeof job === "object" && "title" in job && typeof job.title === "string" ? job.title : "";
      return confirmed("routine-created", routineTitle(result.created, title));
    }
    const outcome = ROUTINE_OUTCOMES[String(input.action)];
    if (outcome !== undefined) return confirmed(outcome, result.title);
  }
  return ordinary;
}
