import type { Session } from "../api/models";
import type { MessageKey } from "../i18n/en";

export const SESSION_NAME_MAX = 60;

export function normalizeSessionName(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

export function validateSessionName(raw: string): MessageKey | null {
  const name = normalizeSessionName(raw);
  if (!name) return "sessions.errorEmpty";
  if (name.length > SESSION_NAME_MAX) return "sessions.errorTooLong";
  return null;
}

export function sessionErrorKey(error: unknown): MessageKey {
  const code = error instanceof Error ? error.message : "";
  if (code === "duplicate_name") return "sessions.errorDuplicate";
  if (code === "invalid_name") return "sessions.errorInvalid";
  if (code === "last_session") return "sessions.errorLast";
  if (code === "not_found") return "sessions.errorNotFound";
  return "common.error";
}

export function routineSessionName(
  routine: { sessionId?: string; system?: boolean },
  sessions: Session[],
  systemLabel: string,
  unassignedLabel: string,
): string {
  if (routine.system) return systemLabel;
  return sessions.find((session) => session.id === routine.sessionId)?.name ?? unassignedLabel;
}
