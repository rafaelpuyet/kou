import { create } from "zustand";
import type { Session } from "../api/models";
import { resumePoint } from "../lib/resume";

export type SessionsStatus = "loading" | "ready" | "offline" | "unpaired";

export interface InstanceSessions {
  list: Session[];
  activeId: string | null;
  status: SessionsStatus;
  error: string | null;
}

interface SessionsState {
  byInstance: Record<string, InstanceSessions>;
  unread: Record<string, number>;
  /** What was unread in a chat when the person came back to it, until the chat marks where it begins. */
  arrived: Record<string, number>;
  setLoading: (instanceId: string) => void;
  setSessions: (instanceId: string, list: Session[], preferredActiveId?: string | null) => void;
  setStatus: (instanceId: string, status: SessionsStatus, error?: string | null) => void;
  updateSession: (instanceId: string, session: Session) => void;
  setActiveSession: (instanceId: string, sessionId: string) => void;
  removeInstance: (instanceId: string) => void;
  markUnread: (key: string, count?: number) => void;
  clearUnread: (key: string) => void;
  clearArrived: (key: string) => void;
}

function initial(instanceId: string): InstanceSessions {
  return { list: [], activeId: resumePoint?.sessions[instanceId] ?? null, status: "loading", error: null };
}

export const useSessionsStore = create<SessionsState>((set, get) => ({
  byInstance: {},
  unread: {},
  arrived: {},

  setLoading(instanceId) {
    set((state) => {
      const current = state.byInstance[instanceId] ?? initial(instanceId);
      return {
        byInstance: {
          ...state.byInstance,
          [instanceId]: { ...current, status: "loading", error: null },
        },
      };
    });
  },

  setSessions(instanceId, list, preferredActiveId) {
    set((state) => {
      const current = state.byInstance[instanceId] ?? initial(instanceId);
      const has = (id: string | null | undefined): id is string =>
        Boolean(id) && list.some((session) => session.id === id);
      const activeId = has(preferredActiveId)
        ? preferredActiveId
        : has(current.activeId)
          ? current.activeId
          : (list.find((session) => session.default)?.id ?? list[0]?.id ?? null);
      const unread = { ...state.unread };
      for (const session of list) {
        if (session.unread === undefined) continue;
        if (session.unread > 0) unread[`${instanceId}:${session.id}`] = session.unread;
        else delete unread[`${instanceId}:${session.id}`];
      }
      return {
        byInstance: {
          ...state.byInstance,
          [instanceId]: { list, activeId, status: "ready", error: null },
        },
        unread,
      };
    });
  },

  setStatus(instanceId, status, error = null) {
    set((state) => {
      const current = state.byInstance[instanceId] ?? initial(instanceId);
      return {
        byInstance: {
          ...state.byInstance,
          [instanceId]: { ...current, status, error },
        },
      };
    });
  },

  updateSession(instanceId, session) {
    set((state) => {
      const current = state.byInstance[instanceId];
      if (!current) return state;
      return {
        byInstance: {
          ...state.byInstance,
          [instanceId]: {
            ...current,
            list: current.list.map((item) => (item.id === session.id ? session : item)),
          },
        },
      };
    });
  },

  setActiveSession(instanceId, sessionId) {
    set((state) => {
      const current = state.byInstance[instanceId] ?? initial(instanceId);
      if (!current.list.some((session) => session.id === sessionId)) return state;
      return {
        byInstance: {
          ...state.byInstance,
          [instanceId]: { ...current, activeId: sessionId },
        },
      };
    });
  },

  removeInstance(instanceId) {
    set((state) => {
      const byInstance = { ...state.byInstance };
      delete byInstance[instanceId];
      const unread: Record<string, number> = {};
      for (const [key, count] of Object.entries(state.unread)) {
        if (!key.startsWith(`${instanceId}:`)) unread[key] = count;
      }
      return { byInstance, unread };
    });
  },

  clearArrived(key) {
    set(({ arrived: { [key]: _seen, ...arrived } }) => ({ arrived }));
  },

  markUnread(key, count = 1) {
    set((state) => ({ unread: { ...state.unread, [key]: (state.unread[key] ?? 0) + count } }));
  },

  clearUnread(key) {
    if (!get().unread[key]) return;
    const unread = { ...get().unread };
    delete unread[key];
    set({ unread });
  },
}));

/** A request that was answered proves the instance is back before the next poll does. */
export function confirmReachable(instanceId: string): void {
  const { byInstance, setStatus } = useSessionsStore.getState();
  if (byInstance[instanceId]?.status === "offline") setStatus(instanceId, "ready");
}
