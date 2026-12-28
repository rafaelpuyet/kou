import { useEffect, useState } from "react";
import { useI18n } from "../../../i18n";
import { getBridge } from "../../../lib/bridge";
import { apiFor } from "../../../session/manager";
import { useAppStore } from "../../../store/app";
import type {
  Integration,
  PermissionsSnapshot,
  PermissionRuleState,
  PermissionTool,
} from "../../../api/models";
import type { McpAccess } from "../../../../../shared/types";
import { parseAccess, rulePatch } from "./helpers";

export function usePermissionsSettings(activeId: string, local: boolean) {
  const { t } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const [snapshot, setSnapshot] = useState<PermissionsSnapshot | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [unsupported, setUnsupported] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [loadKey, setLoadKey] = useState(0);
  const [busyTools, setBusyTools] = useState<Set<string>>(new Set());
  const [execBusy, setExecBusy] = useState<"ask" | "deny" | null>(null);
  const [drafts, setDrafts] = useState({ ask: "", deny: "" });
  const [servers, setServers] = useState<Integration[] | null | undefined>(undefined);
  const [mcpLoadError, setMcpLoadError] = useState(false);
  const [access, setAccess] = useState<Record<string, McpAccess>>({});
  const [accessLoading, setAccessLoading] = useState<Record<string, boolean>>({});
  const [accessError, setAccessError] = useState<Record<string, boolean>>({});
  const [mcpBusy, setMcpBusy] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setUnsupported(false);
    setSnapshot(undefined);
    setServers(undefined);
    setMcpLoadError(false);
    setAccess({});
    setAccessError({});
    void (async () => {
      try {
        const api = await apiFor(activeId);
        if (typeof api.permissions !== "function") {
          if (!cancelled) setUnsupported(true);
          return;
        }
        const permissionsPromise = api.permissions();
        const inventoryPromise =
          typeof api.inventory === "function" ? api.inventory().catch(() => "error" as const) : Promise.resolve(null);
        const [permissionsResult, inventoryResult] = await Promise.allSettled([
          permissionsPromise,
          inventoryPromise,
        ]);
        if (cancelled) return;
        if (permissionsResult.status === "rejected") {
          setLoadError(permissionsResult.reason);
        } else if (permissionsResult.value === null) {
          setUnsupported(true);
        } else {
          setSnapshot(permissionsResult.value);
        }
        if (inventoryResult.status === "fulfilled") {
          if (inventoryResult.value === "error") setMcpLoadError(true);
          else setServers(inventoryResult.value === null ? null : inventoryResult.value.mcp);
        } else {
          setMcpLoadError(true);
        }
      } catch (caught) {
        if (!cancelled) setLoadError(caught);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, loadKey]);

  async function loadMcpAccess(server: string) {
    const bridge = getBridge()?.mcp;
    if (!local || !bridge?.access) return;
    setAccessLoading((current) => ({ ...current, [server]: true }));
    setAccessError((current) => ({ ...current, [server]: false }));
    try {
      const value = parseAccess(await bridge.access(server));
      setAccess((current) => ({ ...current, [server]: value }));
    } catch {
      setAccessError((current) => ({ ...current, [server]: true }));
    } finally {
      setAccessLoading((current) => ({ ...current, [server]: false }));
    }
  }

  useEffect(() => {
    if (!Array.isArray(servers)) return;
    for (const server of servers) {
      if (access[server.name] !== undefined || accessLoading[server.name] || accessError[server.name]) continue;
      void loadMcpAccess(server.name);
    }
  }, [servers, local, access, accessLoading, accessError]);

  async function changeTool(tool: PermissionTool, action: string | null, state: PermissionRuleState) {
    if (!snapshot) return;
    const busyKey = action === null ? tool.name : `${tool.name}.${action}`;
    if (busyTools.has(busyKey)) return;
    const { patch, next } = rulePatch(tool, action, state);
    setSnapshot((current) =>
      current
        ? { ...current, tools: current.tools.map((item) => (item.name === tool.name ? next : item)) }
        : current,
    );
    setBusyTools((current) => new Set(current).add(busyKey));
    try {
      const api = await apiFor(activeId);
      const updated = await api.setPermissions({ tools: { [tool.name]: patch } });
      setSnapshot(updated);
    } catch {
      setSnapshot((current) =>
        current
          ? { ...current, tools: current.tools.map((item) => (item.name === tool.name ? tool : item)) }
          : current,
      );
      toast(t("settings.permissionSaveFailed"), "error");
    } finally {
      setBusyTools((current) => {
        const copy = new Set(current);
        copy.delete(busyKey);
        return copy;
      });
    }
  }

  async function changeExec(kind: "ask" | "deny", next: string[]) {
    if (!snapshot || execBusy !== null) return;
    const previous = snapshot.exec[kind];
    setSnapshot((current) =>
      current ? { ...current, exec: { ...current.exec, [kind]: next } } : current,
    );
    setExecBusy(kind);
    try {
      const api = await apiFor(activeId);
      const updated = await api.setPermissions({ exec: { [kind]: next } });
      setSnapshot(updated);
    } catch {
      setSnapshot((current) =>
        current ? { ...current, exec: { ...current.exec, [kind]: previous } } : current,
      );
      toast(t("settings.permissionSaveFailed"), "error");
    } finally {
      setExecBusy(null);
    }
  }

  function addPattern(kind: "ask" | "deny") {
    if (!snapshot) return;
    const pattern = drafts[kind].trim();
    if (pattern === "" || snapshot.exec[kind].includes(pattern)) return;
    setDrafts((current) => ({ ...current, [kind]: "" }));
    void changeExec(kind, [...snapshot.exec[kind], pattern]);
  }

  async function changeMcpTool(server: string, tool: string, state: PermissionRuleState) {
    const bridge = getBridge()?.mcp;
    const current = access[server];
    const busyKey = `${server}.${tool}`;
    if (!local || !bridge?.setAccess || !current || mcpBusy.has(busyKey)) return;
    const next: McpAccess = { ...current, ask: current.ask, tools: { ...current.tools } };
    if (state === "auto") {
      if (current.ask) {
        next.ask = false;
        const serverTools = Array.isArray(servers)
          ? (servers.find((item) => item.name === server)?.tools ?? [])
          : [];
        for (const name of serverTools) {
          if (name !== tool && next.tools[name] === undefined) next.tools[name] = "ask";
        }
      }
      delete next.tools[tool];
    } else {
      next.tools[tool] = state;
    }
    setAccess((values) => ({ ...values, [server]: next }));
    setMcpBusy((values) => new Set(values).add(busyKey));
    try {
      const ok = await bridge.setAccess(server, next);
      if (!ok) throw new Error("MCP access was not saved");
    } catch {
      setAccess((values) => ({ ...values, [server]: current }));
      toast(t("mcp.accessError"), "error");
    } finally {
      setMcpBusy((values) => {
        const copy = new Set(values);
        copy.delete(busyKey);
        return copy;
      });
    }
  }


  return {
    access,
    accessError,
    accessLoading,
    addPattern,
    busyTools,
    changeExec,
    changeMcpTool,
    changeTool,
    drafts,
    execBusy,
    loadError,
    loadMcpAccess,
    loading,
    mcpBusy,
    mcpLoadError,
    servers,
    setDrafts,
    setLoadKey,
    snapshot,
    t,
    unsupported,
  };
}
