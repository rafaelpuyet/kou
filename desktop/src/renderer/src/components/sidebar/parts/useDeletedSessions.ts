import { useCallback, useEffect, useRef, useState } from "react";
import type { DeletedSession, Session } from "../../../api/models";
import { translateNow } from "../../../i18n";
import { sessionErrorKey } from "../../../lib/sessions";
import { apiFor, refreshSessions } from "../../../session/manager";
import { useAppStore } from "../../../store/app";
import { useSessionsStore } from "../../../store/sessions";

/** `deleted[instanceId]` is missing or null while that server has not confirmed that it keeps deleted sessions. */
export function useDeletedSessions() {
  const byInstance = useSessionsStore((state) => state.byInstance);
  const seen = useRef<Record<string, Session[]>>({});
  const [deleted, setDeleted] = useState<Record<string, DeletedSession[] | null>>({});
  const [restoring, setRestoring] = useState<string | null>(null);

  const reload = useCallback(async (instanceId: string) => {
    const items = await (await apiFor(instanceId)).deletedSessions();
    setDeleted((current) => ({ ...current, [instanceId]: items }));
  }, []);

  // Deleting or restoring from any device refreshes the session list, and this one with it.
  useEffect(() => {
    for (const [instanceId, { list }] of Object.entries(byInstance)) {
      if (!list.length || seen.current[instanceId] === list) continue;
      seen.current[instanceId] = list;
      void reload(instanceId).catch(() => undefined);
    }
  }, [byInstance, reload]);

  async function restoreDeleted(instanceId: string, id: string) {
    if (restoring) return;
    setRestoring(id);
    try {
      await (await apiFor(instanceId)).restoreSession(id);
      await refreshSessions(instanceId);
    } catch (error) {
      useAppStore.getState().toast(translateNow(sessionErrorKey(error)), "error");
    } finally {
      setRestoring(null);
    }
  }

  async function purgeDeleted(instanceId: string, id: string) {
    await (await apiFor(instanceId)).purgeSession(id);
    await reload(instanceId);
  }

  return { deleted, restoring, restoreDeleted, purgeDeleted };
}
