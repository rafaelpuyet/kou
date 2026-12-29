import { useCallback, useEffect, useRef, useState } from "react";
import type { ModelCatalog } from "../../api/models";
import { apiFor } from "../../session/manager";

export interface CatalogState {
  /** `undefined` until it loads; `null` when this instance does not offer one. */
  catalog: ModelCatalog | null | undefined;
  failure: unknown;
  loading: boolean;
  reload: () => Promise<void>;
}

/** The linked providers and their models. A reload keeps the previous ones on screen. */
export function useModelCatalog(activeId: string): CatalogState {
  const [catalog, setCatalog] = useState<ModelCatalog | null | undefined>(undefined);
  const [failure, setFailure] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const run = ++latest.current;
    setLoading(true);
    try {
      const api = await apiFor(activeId);
      const next = typeof api.models === "function" ? await api.models() : null;
      if (run !== latest.current) return;
      setCatalog(next);
      setFailure(null);
    } catch (caught) {
      if (run === latest.current) setFailure(caught ?? new Error());
    } finally {
      if (run === latest.current) setLoading(false);
    }
  }, [activeId]);

  useEffect(() => {
    void reload();
    return () => {
      latest.current += 1;
    };
  }, [reload]);

  return { catalog, failure, loading, reload };
}
