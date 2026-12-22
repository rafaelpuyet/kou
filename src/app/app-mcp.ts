import { statSync } from "node:fs";
import { join } from "node:path";
import { log } from "../logger.js";
import type { McpManager } from "../mcp/manager.js";
import { mcpFileConfigs, mcpServerConfigs, mergeMcpConfigs } from "../mcp/config.js";

interface McpWiringDeps {
  dataDir: string;
  rawConfig: unknown;
  mcp: McpManager;
  mcpCatalog: () => { name: string }[];
}

export function createMcpWiring({ dataDir, rawConfig, mcp, mcpCatalog }: McpWiringDeps) {
  // MCP: connect to configured servers and expose their tools through the codemode
  // catalog. `kou mcp restart` touches data/mcp.reload and this loop reconnects
  // without restarting kou; the catalog provider is live, so codemode sees it.
  let loading: Promise<void> | undefined;
  let requested = false;
  const connectAll = async (): Promise<void> => {
    const configs = mergeMcpConfigs(mcpServerConfigs(rawConfig), mcpFileConfigs(dataDir));
    await mcp.close();
    if (configs.length === 0) {
      log.info("[mcp] servers=none");
      return;
    }
    await mcp.connect(configs);
    log.info(
      `[mcp] servers=${configs.map((c) => c.name).join(",")} tools=${mcpCatalog().map((entry) => entry.name).join(",") || "none"}`,
    );
  };
  // The load in progress may have read the manifest before this change, so it runs once more.
  const loadMcp = (): Promise<void> => {
    requested = true;
    loading ??= Promise.resolve().then(async () => {
      try {
        while (requested) {
          requested = false;
          await connectAll().catch((err: unknown) => {
            if (!requested) throw err;
          });
        }
      } finally {
        loading = undefined;
      }
    });
    return loading;
  };
  // MCP servers can take minutes to answer after a host reboot. They are not a
  // prerequisite for the gateway: connect in the background and register their
  // tools as soon as they are ready, so messages are not blocked by a slow MCP.
  void loadMcp().catch((err: unknown) =>
    log.warn(
      `[mcp] initial connection failed: ${err instanceof Error ? err.message : String(err)}`,
    ),
  );
  const reloadFile = join(dataDir, "mcp.reload");
  let reloadStamp = statSync(reloadFile, { throwIfNoEntry: false })?.mtimeMs;
  const mcpReloadTimer = setInterval(() => {
    let stamp: number;
    try {
      stamp = statSync(reloadFile).mtimeMs;
    } catch {
      return;
    }
    if (loading !== undefined || stamp === reloadStamp) return;
    reloadStamp = stamp;
    void loadMcp().catch((err: unknown) =>
      log.warn(`[mcp] reload failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }, 1_000);
  mcpReloadTimer.unref();
  return {
    loadMcp,
    isReloading: () => loading !== undefined,
    stop: () => clearInterval(mcpReloadTimer),
  };
}

export type McpWiring = ReturnType<typeof createMcpWiring>;
