import { app } from "electron";
import type { HostConfig, McpAccess, McpAddInput } from "../../shared/types";
import { localizeMainErrorFor, mainMessages, mcpAccessDetail, resolveMainLanguage } from "../i18n";
import { callAsHost } from "../local-server";
import {
  DEFAULT_MCP_ACCESS,
  parseMcpAccess,
  parseMcpAddInput,
  parseMcpName,
} from "../mcp";
import { handle, mcpError } from "./ipc-support";
import type { IpcContext } from "./ipc-types";

export async function revokeLocalDevice(dataDir: string | null, id: string, baseUrl?: string): Promise<void> {
  const { status, detail } = await callAsHost(dataDir, { method: "POST", path: "/devices/revoke", body: { id } }, baseUrl);
  if (status !== 200) throw new Error(detail || `Could not revoke the device (HTTP ${status}).`);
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

  handle("host:status", () => host.status());
  handle("host:start", wrapped(() => host.start()));
  handle("host:stop", wrapped(() => host.stop()));
  handle("host:restart", wrapped(() => host.restart()));
  handle("host:refresh", wrapped(() => host.refresh()));
  handle("host:setEnabled", wrapped((_event: unknown, enabled: unknown) => host.setEnabled(enabled === true)));
  handle("host:config", () => host.getConfig());
  handle("host:saveConfig", trusted(wrapped((_event: unknown, config: HostConfig) => host.saveConfig(config))));
  handle("host:addProvider", trusted(wrapped((_event: unknown, input: unknown) => host.addProvider(input))));
  handle("host:forgetProvider", trusted(wrapped((_event: unknown, provider: unknown) => host.forgetProvider(provider))));
  handle("host:waitForPairCode", (_event, timeoutMs: unknown) =>
    host.waitForPairCode(typeof timeoutMs === "number" ? timeoutMs : undefined),
  );

  handle(
    "devices:revoke",
    trusted(
      wrapped(async (_event: unknown, raw: unknown) => {
        const id = typeof raw === "string" ? raw.trim() : "";
        if (!id) throw new Error("A device id is required.");
        await revokeLocalDevice(host.dataPath(), id);
      }),
    ),
  );
  handle("mcp:list", async (event) => {
    try {
      if (!isTrusted(event)) throw new Error("unavailable");
      return await mcp.list();
    } catch (error) {
      throw mcpError(error);
    }
  });

  handle("mcp:add", async (event, raw: unknown): Promise<boolean> => {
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

  handle("mcp:remove", async (event, raw: unknown): Promise<boolean> => {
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

  handle("mcp:reload", async (event) => {
    try {
      if (!isTrusted(event)) throw new Error("unavailable");
      await mcp.reload();
    } catch (error) {
      throw mcpError(error);
    }
  });

  handle("mcp:access", async (event, raw: unknown): Promise<McpAccess> => {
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

  handle(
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
