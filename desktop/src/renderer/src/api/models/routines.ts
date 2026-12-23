import { asObject, instantString, list, str, toEpoch } from "./parse";

export interface Routine {
  id?: string;
  eventIntervalMs?: number;
  name: string;
  titleCode: string;
  schedule: string;
  next: string;
  paused: boolean;
  system: boolean;
  prompt: string;
  sessionId?: string;
  /** Its own model profile, "" when it follows its session. Absent when it cannot choose one. */
  modelProfile?: string;
}

export interface Session {
  id: string;
  name: string;
  default: boolean;
  createdAt: string;
  lastAt: string;
  modelProfile?: string;
  /** Shared count; absent until a client marks the session as read. */
  unread?: number;
}

export interface DeletedSession {
  id: string;
  name: string;
  purgeAt: number;
}

export function parseRoutine(raw: unknown): Routine {
  const json = asObject(raw);
  const sessionId = str(json.sessionId).trim();
  const id = str(json.id);
  return {
    ...(id ? { id } : {}),
    ...(id && typeof json.modelProfile === "string" ? { modelProfile: json.modelProfile } : {}),
    name: str(json.name),
    titleCode: str(json.titleCode),
    schedule: str(json.schedule),
    next: str(json.next),
    paused: json.paused === true,
    system: json.system === true,
    ...(typeof json.eventIntervalMs === "number" && json.eventIntervalMs >= 1000
      ? { eventIntervalMs: json.eventIntervalMs }
      : {}),
    prompt: str(json.prompt),
    ...(sessionId ? { sessionId } : {}),
  };
}

export function parseSession(raw: unknown): Session {
  const json = asObject(raw);
  const modelProfile = str(json.modelProfile).trim();
  return {
    id: str(json.id),
    name: str(json.name),
    default: json.default === true,
    createdAt: instantString(json.createdAt),
    lastAt: instantString(json.lastAt),
    ...(modelProfile ? { modelProfile } : {}),
    ...(typeof json.unread === "number" ? { unread: json.unread } : {}),
  };
}

export function parseDeletedSessions(raw: unknown): DeletedSession[] {
  return list(asObject(raw).sessions)
    .map(asObject)
    .map((json) => ({ id: str(json.id), name: str(json.name), purgeAt: toEpoch(json.purgeAt) }))
    .filter((session) => session.id.length > 0);
}

export function parseSessionList(raw: unknown): Session[] {
  const json = asObject(raw);
  return list(json.sessions)
    .map(parseSession)
    .filter((session) => session.id.length > 0);
}
