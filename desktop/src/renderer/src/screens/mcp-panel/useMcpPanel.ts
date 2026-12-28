import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { McpAccess, McpAddInput } from "../../../../shared/types";
import type { Integration, Inventory } from "../../api/models";
import { useI18n } from "../../i18n";
import type { MessageKey } from "../../i18n";
import { getBridge } from "../../lib/bridge";
import { apiFor } from "../../session/manager";
import { errorKey, accessErrorKey, parseAccess, buildMcpPayload, POLL_MS, LOADING_MS, STEP_MS, type Notice, type AccessEditor, type ToolChoice } from "./helpers";

export function useMcpPanel({ activeId, local }: { activeId: string; local: boolean }) {
  const { t } = useI18n();
  const [inventory, setInventory] = useState<Inventory | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<unknown>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [names, setNames] = useState<string[]>([]);
  const [namesUnavailable, setNamesUnavailable] = useState(false);
  const [namesFailed, setNamesFailed] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [mode, setMode] = useState<"http" | "command">("http");
  const [formError, setFormError] = useState<MessageKey | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [addReadOnly, setAddReadOnly] = useState(false);
  const [addAsk, setAddAsk] = useState(false);
  const [editor, setEditor] = useState<AccessEditor | null>(null);
  const alive = useRef(true),
    pollUntil = useRef(0),
    editorReq = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    editorReq.current += 1;
    setEditor(null);
  }, [activeId, local]);

  useEffect(() => {
    if (notice?.tone !== "status") return;
    const timer = setTimeout(() => setNotice(null), POLL_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    let stopped = false,
      sawLoading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);

    async function loadInventory() {
      try {
        const next = await (await apiFor(activeId)).inventory();
        if (stopped) return;
        if (next?.loading) sawLoading = true;
        setInventory(next);
        setFailed(null);
        setLoading(false);
        setNotice((cur) => {
          if (cur?.tone !== "status") return cur;
          if (cur.key === "mcp.reconnectStarted" && sawLoading && !next?.loading) return null;
          if (
            cur.key === "mcp.savedPending" &&
            next?.mcp?.some((m) => m.name.toLowerCase() === cur.name?.toLowerCase() && m.active)
          )
            return null;
          return cur;
        });
        if (next?.loading) timer = setTimeout(() => void loadInventory(), LOADING_MS);
        else if (Date.now() < pollUntil.current) timer = setTimeout(() => void loadInventory(), STEP_MS);
      } catch (caught) {
        if (stopped) return;
        setFailed(caught);
        setLoading(false);
        if (Date.now() < pollUntil.current) timer = setTimeout(() => void loadInventory(), STEP_MS);
      }
    }

    async function loadNames() {
      if (!local) {
        setNames([]);
        setNamesFailed(false);
        setNamesUnavailable(false);
        return;
      }
      const bridge = getBridge()?.mcp;
      if (!bridge) {
        setNames([]);
        setNamesFailed(false);
        setNamesUnavailable(true);
        return;
      }
      setNamesUnavailable(false);
      try {
        const fetched = await bridge.list();
        if (stopped) return;
        setNames(fetched);
        setNamesFailed(false);
      } catch {
        if (!stopped) setNamesFailed(true);
      }
    }

    void loadInventory();
    void loadNames();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeId, local, refreshKey]);

  function startPolling() {
    pollUntil.current = Date.now() + POLL_MS;
    setRefreshKey((key) => key + 1);
  }

  function closeForm() {
    if (busy) return;
    setFormOpen(false);
    setMode("http");
    setFormError(null);
    setAddReadOnly(false);
    setAddAsk(false);
  }

  function openAccess(name: string) {
    if (busy) return;
    const bridge = getBridge()?.mcp;
    const request = ++editorReq.current;
    setNotice(null);
    setEditor({ name, loading: true, saving: false, error: null, access: null });
    if (!bridge?.access) {
      setEditor({
        name,
        loading: false,
        saving: false,
        error: "mcp.error.unavailable",
        access: null,
      });
      return;
    }
    void (async () => {
      try {
        const access = parseAccess(await bridge.access(name));
        if (!alive.current || editorReq.current !== request) return;
        setEditor({ name, loading: false, saving: false, error: null, access });
      } catch (error) {
        if (!alive.current || editorReq.current !== request) return;
        setEditor({
          name,
          loading: false,
          saving: false,
          error: accessErrorKey(error),
          access: null,
        });
      }
    })();
  }

  function closeAccess() {
    if (editor?.saving) return;
    editorReq.current += 1;
    setEditor(null);
  }

  function toggleAccess(name: string) {
    if (editor?.name === name) {
      closeAccess();
      return;
    }
    openAccess(name);
  }

  function updateEditorAccess(update: (access: McpAccess) => McpAccess) {
    setEditor((current) => {
      if (!current?.access || current.loading || current.saving) return current;
      return { ...current, access: update(current.access), error: null };
    });
  }

  function setEditorGlobal(key: "readOnly" | "ask", value: boolean) {
    updateEditorAccess((access) =>
      key === "readOnly" ? { ...access, readOnly: value } : { ...access, ask: value },
    );
  }

  function setToolChoice(tool: string, choice: ToolChoice) {
    updateEditorAccess((access) => {
      const tools = { ...access.tools };
      if (choice === "inherit") delete tools[tool];
      else tools[tool] = choice;
      return { ...access, tools };
    });
  }

  async function saveAccess() {
    if (!editor || editor.loading || editor.saving || !editor.access) return;
    const name = editor.name;
    const next: McpAccess = {
      readOnly: editor.access.readOnly,
      ask: editor.access.ask,
      tools: { ...editor.access.tools },
    };
    const bridge = getBridge()?.mcp;
    if (!bridge?.setAccess) {
      setEditor((current) =>
        current?.name === name ? { ...current, error: "mcp.error.unavailable" } : current,
      );
      return;
    }
    const request = editorReq.current;
    setEditor((current) =>
      current?.name === name ? { ...current, saving: true, error: null } : current,
    );
    try {
      const ok = await bridge.setAccess(name, next);
      if (!alive.current || editorReq.current !== request) return;
      if (!ok) {
        setEditor((current) =>
          current?.name === name ? { ...current, saving: false } : current,
        );
        return;
      }
      editorReq.current += 1;
      setEditor(null);
      setNotice({ tone: "status", key: "mcp.accessSaved" });
    } catch (error) {
      if (!alive.current || editorReq.current !== request) return;
      setEditor((current) =>
        current?.name === name
          ? { ...current, saving: false, error: accessErrorKey(error) }
          : current,
      );
    }
  }

  const rows = useMemo(() => {
    type Row = { name: string; integration?: Integration; managedName?: string };
    const map = new Map<string, Row>();
    for (const item of inventory?.mcp ?? [])
      map.set(item.name.toLowerCase(), { name: item.name, integration: item });
    for (const name of names) {
      const key = name.toLowerCase(),
        existing = map.get(key);
      if (existing) existing.managedName = name;
      else map.set(key, { name, managedName: name });
    }
    return Array.from(map.values());
  }, [inventory, names]);

  useEffect(() => {
    if (!editor) return;
    if (!local || !rows.some((row) => row.managedName === editor.name)) {
      editorReq.current += 1;
      setEditor(null);
    }
  }, [editor, local, rows]);

  const existingNames = new Set(rows.map((row) => row.name.toLowerCase()));
  const unavailable = inventory === null;
  const blocked = unavailable || namesUnavailable || namesFailed || !inventory || inventory.loading || Boolean(failed);
  const initialLoading = loading && inventory === undefined;
  const refreshing = loading && inventory !== undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!local || blocked) {
      setFormError("mcp.error.unavailable");
      return;
    }
    const data = new FormData(event.currentTarget);
    const built = buildMcpPayload(data, mode, addReadOnly, addAsk, existingNames);
    if ("error" in built) {
      setFormError(built.error);
      return;
    }
    const payload: McpAddInput = built.payload;
    const name = payload.name;
    const bridge = getBridge()?.mcp;
    if (!bridge) {
      setFormError("mcp.error.unavailable");
      return;
    }
    setBusy(true);
    setFormError(null);
    setNotice(null);
    try {
      const ok = await bridge.add(payload);
      if (!ok || !alive.current) return;
      setNames((prev) => [...prev, name]);
      setFormOpen(false);
      setMode("http");
      setAddReadOnly(false);
      setAddAsk(false);
      setNotice({ tone: "status", key: "mcp.savedPending", name });
      startPolling();
    } catch (error) {
      if (alive.current) setFormError(errorKey(error));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function removeServer(name: string) {
    if (busy || !local || blocked) return;
    const bridge = getBridge()?.mcp;
    if (!bridge) {
      setNotice({ tone: "error", key: "mcp.error.unavailable" });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const ok = await bridge.remove(name);
      if (!ok || !alive.current) return;
      setNames((prev) => prev.filter((n) => n.toLowerCase() !== name.toLowerCase()));
      if (editor && editor.name.toLowerCase() === name.toLowerCase()) {
        editorReq.current += 1;
        setEditor(null);
      }
      setNotice({ tone: "status", key: "mcp.removed" });
      startPolling();
    } catch (error) {
      if (alive.current) setNotice({ tone: "error", key: errorKey(error) });
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function reconnectAll() {
    if (busy || !local || blocked) return;
    const bridge = getBridge()?.mcp;
    if (!bridge) {
      setNotice({ tone: "error", key: "mcp.error.unavailable" });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await bridge.reload();
      if (!alive.current) return;
      setNotice({ tone: "status", key: "mcp.reconnectStarted" });
      startPolling();
    } catch (error) {
      if (!alive.current) return;
      const key = errorKey(error);
      setNotice({ tone: "error", key: key === "mcp.error.failed" ? "mcp.error.reload" : key });
    } finally {
      if (alive.current) setBusy(false);
    }
  }


  return {
    addAsk,
    addReadOnly,
    blocked,
    busy,
    closeAccess,
    closeForm,
    editor,
    editorReq,
    failed,
    formError,
    formOpen,
    initialLoading,
    inventory,
    loading,
    local,
    mode,
    namesFailed,
    namesUnavailable,
    notice,
    openAccess,
    reconnectAll,
    refreshing,
    removeServer,
    rows,
    saveAccess,
    setAddAsk,
    setAddReadOnly,
    setEditor,
    setEditorGlobal,
    setFormError,
    setFormOpen,
    setMode,
    setNotice,
    setRefreshKey,
    setToolChoice,
    submit,
    t,
    toggleAccess,
    unavailable,
  };
}
