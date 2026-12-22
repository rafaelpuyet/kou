import { basename } from "node:path";
import { app, dialog, ipcMain } from "electron";
import type { CaptureTarget, LanguagePref, Prefs, ThemePref } from "../../shared/types";
import { isValidAccelerator } from "../../shared/shortcut";
import { mainMessages, resolveMainLanguage } from "../i18n";
import type { McpErrorCode } from "../mcp";
import type { IpcContext, IpcDeps, IpcEvent } from "./ipc-types";

const channels = new Set<string>();

/** Registers a handler, replacing one left behind by another build of the runtime. */
export function handle(channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void {
  ipcMain.removeHandler(channel);
  ipcMain.handle(channel, listener);
  channels.add(channel);
}

export function removeIpcHandlers(): void {
  for (const channel of channels) ipcMain.removeHandler(channel);
  channels.clear();
}

const THEMES: ThemePref[] = ["system", "light", "dark"];
const LANGUAGES: LanguagePref[] = ["system", "en", "es"];
const MCP_ERROR_CODES = new Set<McpErrorCode>(["invalid", "duplicate", "manifest", "unavailable"]);

function mcpError(error: unknown): Error {
  const code = error instanceof Error ? (error.message as McpErrorCode) : null;
  if (code && MCP_ERROR_CODES.has(code)) return new Error(code);
  return new Error("unavailable");
}

function sanitizePrefsPatch(patch: Partial<Prefs>): Partial<Prefs> {
  const clean: Partial<Prefs> = {};
  if (typeof patch.theme === "string" && THEMES.includes(patch.theme)) clean.theme = patch.theme;
  if (typeof patch.language === "string" && LANGUAGES.includes(patch.language)) {
    clean.language = patch.language;
  }
  if (typeof patch.closeToTray === "boolean") clean.closeToTray = patch.closeToTray;
  if (typeof patch.notifications === "boolean") clean.notifications = patch.notifications;
  if (typeof patch.startAtLogin === "boolean") clean.startAtLogin = patch.startAtLogin;
  if (typeof patch.hostEnabled === "boolean") clean.hostEnabled = patch.hostEnabled;
  if (typeof patch.captureShortcut === "string") {
    const accelerator = patch.captureShortcut.trim();
    if (isValidAccelerator(accelerator)) clean.captureShortcut = accelerator;
  }
  if (typeof patch.dictationShortcut === "string") {
    const accelerator = patch.dictationShortcut.trim();
    if (isValidAccelerator(accelerator)) clean.dictationShortcut = accelerator;
  }
  return clean;
}

function sanitizeTarget(raw: unknown): CaptureTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { instanceId?: unknown; sessionId?: unknown };
  if (typeof value.instanceId !== "string" || value.instanceId.trim() === "") return null;
  if (typeof value.sessionId !== "string" || value.sessionId.trim() === "") return null;
  return { instanceId: value.instanceId.trim(), sessionId: value.sessionId.trim() };
}

function safeFileName(name: string): string {
  const base = basename(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim();
  return base || "file";
}

export { sanitizePrefsPatch, sanitizeTarget, safeFileName, mcpError };

export function createIpcContext(deps: IpcDeps, mcp: IpcContext["mcp"]): IpcContext {
  const { prefs, getWindow } = deps;

  const isTrusted = (event: IpcEvent): boolean => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return false;
    if (event.sender !== win.webContents) return false;
    // Main-frame check keeps MCP mutations out of subframes and other web contents.
    const frame = event.senderFrame;
    return frame !== null && (frame === undefined || frame === win.webContents.mainFrame);
  };

  const trusted = <A extends unknown[], R>(
    handler: (event: IpcEvent, ...args: A) => R,
  ) => (event: IpcEvent, ...args: A): R => {
    if (!isTrusted(event)) throw new Error("unavailable");
    return handler(event, ...args);
  };

  const confirmMcp = async (event: IpcEvent, message: string, detail: string): Promise<boolean> => {
    if (!isTrusted(event)) throw new Error("unavailable");
    const win = getWindow();
    if (!win) throw new Error("unavailable");
    const m = mainMessages(resolveMainLanguage(prefs.get().language, app.getLocale()));
    const options = {
      type: "warning" as const,
      noLink: true,
      title: m.mcpConfirmTitle,
      message,
      detail,
      buttons: [m.mcpConfirm, m.mcpCancel],
      defaultId: 1,
      cancelId: 1,
    };
    let confirmed = false;
    try {
      const result = await dialog.showMessageBox(win, options);
      confirmed = result.response === 0;
    } catch {
      throw new Error("unavailable");
    }
    return confirmed;
  };

  return { deps, mcp, isTrusted, trusted, confirmMcp };
}
