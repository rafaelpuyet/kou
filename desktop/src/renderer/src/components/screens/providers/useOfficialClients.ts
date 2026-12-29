import { useCallback, useEffect, useState } from "react";
import type { OfficialClient } from "../../../api/models";
import { apiFor } from "../../../session/manager";

export interface ClientsState {
  /** `undefined` until they load; empty when this instance does not offer them. */
  clients: OfficialClient[] | undefined;
  change: (id: OfficialClient["id"], next: { enabled?: boolean; routines?: boolean }) => Promise<void>;
}

export function useOfficialClients(activeId: string): ClientsState {
  const [clients, setClients] = useState<OfficialClient[] | undefined>(undefined);

  useEffect(() => {
    let stopped = false;
    setClients(undefined);
    void apiFor(activeId)
      .then((api) => api.clients())
      .catch(() => [])
      .then((list) => {
        if (!stopped) setClients(list);
      });
    return () => {
      stopped = true;
    };
  }, [activeId]);

  const change = useCallback<ClientsState["change"]>(async (id, next) => {
    const saved = await (await apiFor(activeId)).setClient(id, next);
    setClients((current) => current?.map((client) => (client.id === saved.id ? saved : client)));
  }, [activeId]);

  return { clients, change };
}
