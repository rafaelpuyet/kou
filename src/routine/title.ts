import type { RoutineTitleCode } from "@kou/protocol";
import { oneLine } from "../text.js";

export function routineTitleCode(name: string, title?: string): RoutineTitleCode | undefined {
  if (oneLine(title) !== "") return undefined;
  const notice = /^dreaming-(morning|urgent)-\d{2}-\d{2}-\d{4}$/.exec(name);
  if (notice) return notice[1] === "morning" ? "morning-briefing" : "urgent-notice";
  if (name === "dreaming") return "dreaming";
  if (name === "journal-close") return "journal-close";
  if (name === "todo_followup") return "todo-review";
  return undefined;
}

export function routineTitle(name: string, title?: string): string {
  const label = oneLine(title);
  if (label) return label;
  const notice = /^dreaming-(morning|urgent)-\d{2}-\d{2}-\d{4}$/.exec(name);
  if (notice) return notice[1] === "morning" ? "Morning briefing" : "Urgent notice";
  const words = name.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
