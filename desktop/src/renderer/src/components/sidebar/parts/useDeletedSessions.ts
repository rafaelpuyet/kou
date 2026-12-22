import { useCallback, useEffect, useState } from "react";
import type { DeletedSession } from "../../../api/models";
import { translateNow } from "../../../i18n";
import { sessionErrorKey } from "../../../lib/sessions";
import { apiFor, refreshSessions } from "../../../session/manager";
import { useAppStore } from "../../../store/app";
import { useSessionsStore } from "../../../store/sessions";

/** `deleted` is null while the server has not confirmed that it keeps deleted sessions. */
export function useDeletedSessions(instanceId: string | null) {
  const sessions = useSessionsStore((state) => (instanceId ? state.byInstance[instanceId]?.list : undefined));
  const [loaded, setLoaded] = useState<{ instanceId: string; items: DeletedSession[] | null } | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);

  const reload = useCallback(async (id: string) => {
    const items = await (await apiFor(id)).deletedSessions();
    if (useAppStore.getState().activeId === id) setLoaded({ instanceId: id, items });
  }, []);

  // Deleting or restoring from any device refreshes the session list, and this one with it.
  useEffect(() => {
    if (instanceId && sessions?.length) void reload(instanceId).catch(() => undefined);
  }, [instanceId, sessions, reload]);

  async function restoreDeleted(id: string) {
    if (!instanceId || restoring) return;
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

  async function purgeDeleted(id: string) {
    if (!instanceId) return;
    await (await apiFor(instanceId)).purgeSession(id);
    await reload(instanceId);
  }

  return {
    deleted: loaded?.instanceId === instanceId ? loaded.items : null,
    restoring,
    restoreDeleted,
    purgeDeleted,
  };
}
