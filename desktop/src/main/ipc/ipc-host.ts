import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { app, ipcMain } from "electron";
import type { HostConfig, McpAccess, McpAddInput } from "../../shared/types";
import { LOCAL_SERVER_URL } from "../host";
import { localizeMainErrorFor, mainMessages, mcpAccessDetail, resolveMainLanguage } from "../i18n";
import {
  DEFAULT_MCP_ACCESS,
  parseMcpAccess,
  parseMcpAddInput,
  parseMcpName,
} from "../mcp";
import { mcpError } from "./ipc-support";
import type { IpcContext } from "./ipc-types";

/** Revokes a device through the local server's host admin token; the token never leaves main. */
export async function revokeLocalDevice(
  dataDir: string | null,
  id: string,
  baseUrl = LOCAL_SERVER_URL,
): Promise<void> {
  if (!dataDir) throw new Error("Local server data folder is not available.");
  let token = "";
  try {
    token = (await readFile(join(dataDir, "push", "host-admin.token"), "utf8")).trim();
  } catch {
    throw new Error("Local server admin token is not available.");
  }
  if (!token) throw new Error("Local server admin token is not available.");
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/devices/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kou-host-token": token,
      },
      body: JSON.stringify({ id }),
    });
  } catch {
    throw new Error("Could not reach the local server.");
  }
  if (response.status === 200) return;
  let detail = "";
  try {
    const text = (await response.text()).trim();
    if (text) {
      try {
        const body = JSON.parse(text) as { error?: unknown; message?: unknown };
        if (typeof body.error === "string" && body.error.trim()) detail = body.error.trim();
        else if (typeof body.message === "string" && body.message.trim()) {
          detail = body.message.trim();
        }
      } catch {
        detail = text.slice(0, 200);
      }
    }
  } catch {
    // Keep the generic message when the body cannot be read.
  }
  throw new Error(detail || `Could not revoke the device (HTTP ${response.status}).`);
}

export function registerHostHandlers(ctx: IpcContext): void {
  const { deps, mcp } = ctx;
  const { prefs, host } = deps;
  const { isTrusted, trusted, confirmMcp } = ctx;
  const localize = (error: unknown) =>
    localizeMainErrorFor(prefs.get().language, app.getLocale(), error);
  const wrapped =
    <A extends unknown[], R>(run: (...args: A) => R | Promise<R>) =>
    async (...args: A): Promise<R> => {
      try {
        return await run(...args);
      } catch (error) {
        throw localize(error);
      }
    };

  ipcMain.handle("host:status", () => host.status());
  ipcMain.handle("host:start", wrapped(() => host.start()));
  ipcMain.handle("host:stop", wrapped(() => host.stop()));
  ipcMain.handle("host:restart", wrapped(() => host.restart()));
  ipcMain.handle("host:refresh", wrapped(() => host.refresh()));
  ipcMain.handle("host:setEnabled", wrapped((_event: unknown, enabled: unknown) => host.setEnabled(enabled === true)));
  ipcMain.handle("host:providers", () => host.providers());
  ipcMain.handle(
    "host:switchProvider",
    wrapped((_event: unknown, next: HostConfig | number, current: Pick<HostConfig, "model" | "fallback">) =>
      host.switchProvider(next, current),
    ),
  );
  ipcMain.handle("host:config", () => host.getConfig());
  ipcMain.handle("host:saveConfig", trusted(wrapped((_event: unknown, config: HostConfig) => host.saveConfig(config))));
  ipcMain.handle("host:removeProvider", trusted(wrapped((_event: unknown, slot: number) => host.removeProvider(slot))));
  ipcMain.handle("host:clearActiveProvider", trusted(wrapped(() => host.clearActiveProvider())));
  ipcMain.handle("host:waitForPairCode", (_event, timeoutMs: unknown) =>
    host.waitForPairCode(typeof timeoutMs === "number" ? timeoutMs : undefined),
  );

  ipcMain.handle(
    "devices:revoke",
    trusted(
      wrapped(async (_event: unknown, raw: unknown) => {
        const id = typeof raw === "string" ? raw.trim() : "";
        if (!id) throw new Error("A device id is required.");
        await revokeLocalDevice(host.dataPath(), id);
      }),
    ),
  );
  ipcMain.handle("mcp:list", async (event) => {
    try {
      if (!isTrusted(event)) throw new Error("unavailable");
      return await mcp.list();
    } catch (error) {
      throw mcpError(error);
    }
  });

  ipcMain.handle("mcp:add", async (event, raw: unknown): Promise<boolean> => {
    try {
      if (!isTrusted(event)) throw new Error("unavailable");
      let input: McpAddInput;
      try {
        input = parseMcpAddInput(raw);
      } catch {
        throw new Error("invalid");
      }
      const language = resolveMainLanguage(prefs.get().language, app.getLocale());
      const m = mainMessages(language);
      const target =
        "url" in input
          ? JSON.stringify(input.url)
          : JSON.stringify({ command: input.command, args: input.args }, null, 2);
      // The dialog shows the exact value; it never executes or inspects the command.
      const message = m.mcpAddServer(JSON.stringify(input.name));
      const accessDetail = mcpAccessDetail(input.access ?? DEFAULT_MCP_ACCESS, language);
      const detail =
        "url" in input
          ? m.mcpAddUrlDetail(target, accessDetail)
          : m.mcpAddCommandDetail(target, accessDetail);
      const confirmed = await confirmMcp(event, message, detail);
      if (!confirmed) return false;
      await mcp.add(input);
      return true;
    } catch (error) {
      throw mcpError(error);
    }
  });

  ipcMain.handle("mcp:remove", async (event, raw: unknown): Promise<boolean> => {
    try {
      if (!isTrusted(event)) throw new Error("unavailable");
      let name: string;
      try {
        name = parseMcpName(raw);
      } catch {
        throw new Error("invalid");
      }
      const m = mainMessages(resolveMainLanguage(prefs.get().language, app.getLocale()));
      const message = m.mcpRemoveServer(JSON.stringify(name));
      const detail = m.mcpRemoveDetail;
      const confirmed = await confirmMcp(event, message, detail);
      if (!confirmed) return false;
      await mcp.remove(name);
      return true;
    } catch (error) {
      throw mcpError(error);
    }
  });

  ipcMain.handle("mcp:reload", async (event) => {
    try {
      if (!isTrusted(event)) throw new Error("unavailable");
      await mcp.reload();
    } catch (error) {
      throw mcpError(error);
    }
  });

  ipcMain.handle("mcp:access", async (event, raw: unknown): Promise<McpAccess> => {
    try {
      if (!isTrusted(event)) throw new Error("unavailable");
      let name: string;
      try {
        name = parseMcpName(raw);
      } catch {
        throw new Error("invalid");
      }
      return await mcp.access(name);
    } catch (error) {
      throw mcpError(error);
    }
  });

  ipcMain.handle(
    "mcp:setAccess",
    async (event, rawName: unknown, rawAccess: unknown): Promise<boolean> => {
      try {
        if (!isTrusted(event)) throw new Error("unavailable");
        let name: string;
        let access: McpAccess;
        try {
          name = parseMcpName(rawName);
          access = parseMcpAccess(rawAccess);
        } catch {
          throw new Error("invalid");
        }
        const names = await mcp.list();
        if (!names.includes(name)) throw new Error("invalid");
        const language = resolveMainLanguage(prefs.get().language, app.getLocale());
        const m = mainMessages(language);
        const message = m.mcpChangeAccess(JSON.stringify(name));
        const detail = m.mcpChangeAccessDetail(mcpAccessDetail(access, language));
        const confirmed = await confirmMcp(event, message, detail);
        if (!confirmed) return false;
        await mcp.setAccess(name, access);
        return true;
      } catch (error) {
        throw mcpError(error);
      }
    },
  );
}
